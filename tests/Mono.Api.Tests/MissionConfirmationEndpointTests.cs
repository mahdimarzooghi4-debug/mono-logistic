using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Mono.Api.Domain;
using Mono.Api.Persistence;
using Mono.Api.Security;
using Npgsql;
using Xunit;

namespace Mono.Api.Tests;

[Collection("Mono PostgreSQL")]
public sealed class MissionConfirmationEndpointTests
{
    private const string ApiKey =
        "mono_live_0123456789abcdef_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    [Fact]
    public async Task Customer_cancellation_is_tenant_scoped_idempotent_and_serialized()
    {
        var connectionString = Environment.GetEnvironmentVariable("MONO_TEST_DATABASE");
        if (string.IsNullOrWhiteSpace(connectionString))
            return;

        var schema = "mission_cancel_" + Guid.NewGuid().ToString("N");
        var adminConnectionString = new NpgsqlConnectionStringBuilder(connectionString).ConnectionString;
        await using (var admin = new NpgsqlConnection(adminConnectionString))
        {
            await admin.OpenAsync();
            await using var create = new NpgsqlCommand($"CREATE SCHEMA {schema};", admin);
            await create.ExecuteNonQueryAsync();
        }

        try
        {
            var scoped = new NpgsqlConnectionStringBuilder(connectionString) { SearchPath = schema };
            await using var dataSource = NpgsqlDataSource.Create(scoped.ConnectionString);
            await ApplyMigrationsAsync(dataSource, includeMissionLifecycle: true);

            var customer = Customer.Create("Mission Cancellation Test", "ACTIVE");
            var otherCustomer = Customer.Create("Other Mission Cancellation Test", "ACTIVE");
            await InsertCustomerAsync(dataSource, customer);
            await InsertCustomerAsync(dataSource, otherCustomer);
            var branch = Branch.Create(customer.CustomerId, "Cancellation Branch", "ACTIVE");
            var branches = new CustomerBranchRepository(dataSource, new FixedCustomerContext(customer.CustomerId));
            await branches.CreateBranchAsync(branch);

            var requestInput = new DeliveryRequestInput
            {
                ExternalReference = "CANCEL-ORDER-1",
                BranchId = branch.BranchId,
                Pickup = new DeliveryLocationInput { AddressText = "Pickup" },
                Dropoff = new DeliveryLocationInput { AddressText = "Dropoff" },
                Shipment = new DeliveryShipmentInput
                    { ShipmentModel = "BAG_BASED", BagCount = 1, LoadClass = "S" },
                RequestedService = "URBAN_DELIVERY",
                RequestedPriority = "STANDARD"
            };
            var requests = new PostgresDeliveryRequestRepository(
                dataSource, new FixedCustomerContext(customer.CustomerId));
            var created = await requests.CreateOrReplayAsync(
                branch.BranchId, requestInput.ExternalReference, "cancel-intake-1", requestInput.ToCanonicalJson());

            var quoteId = "qte_0123456789abcdef0123456789abcdef";
            var promiseId = "prm_0123456789abcdef0123456789abcdef";
            var committedAt = DateTimeOffset.UtcNow.AddHours(2);
            await InsertQuoteAsync(dataSource, customer.CustomerId, created.DeliveryRequestId, quoteId);
            await InsertPromiseAsync(dataSource, customer.CustomerId,
                created.DeliveryRequestId, promiseId, committedAt);

            await using var ownerFactory = CreateFactory(dataSource, customer.CustomerId,
                ["delivery-requests.write", "missions.cancel", "delivery-requests.read"]);
            await using var foreignFactory = CreateFactory(dataSource, otherCustomer.CustomerId, ["missions.cancel"]);
            await using var noCancelFactory = CreateFactory(dataSource, customer.CustomerId, ["delivery-requests.read"]);
            using var ownerClient = ownerFactory.CreateClient();
            using var foreignClient = foreignFactory.CreateClient();
            using var noCancelClient = noCancelFactory.CreateClient();
            ownerClient.DefaultRequestHeaders.Add(MonoApiKeyDefaults.HeaderName, ApiKey);
            foreignClient.DefaultRequestHeaders.Add(MonoApiKeyDefaults.HeaderName, ApiKey);
            noCancelClient.DefaultRequestHeaders.Add(MonoApiKeyDefaults.HeaderName, ApiKey);

            var confirmed = await PostAsync(ownerClient,
                $"/v1/delivery-requests/{created.DeliveryRequestId}/confirm",
                "cancel-confirm-1", new MissionConfirmationInput(quoteId, 1));
            Assert.Equal(HttpStatusCode.OK, confirmed.StatusCode);
            using var missionResponse = JsonDocument.Parse(await confirmed.Content.ReadAsStringAsync());
            var missionId = missionResponse.RootElement.GetProperty("mission_id").GetString()!;
            var cancelPath = $"/v1/missions/{missionId}/cancel";
            var body = new MissionCancellationInput("CUSTOMER_CANCELLED", "cancel-order-1");

            var race = await Task.WhenAll(
                PostCancellationAsync(ownerClient, cancelPath, "cancel-race-a", body),
                PostCancellationAsync(ownerClient, cancelPath, "cancel-race-b", body));
            Assert.Single(race, response => response.StatusCode == HttpStatusCode.OK);
            Assert.Single(race, response => response.StatusCode == HttpStatusCode.Conflict);
            var winnerKey = race[0].StatusCode == HttpStatusCode.OK ? "cancel-race-a" : "cancel-race-b";
            var winner = race.Single(response => response.StatusCode == HttpStatusCode.OK);
            var replay = await PostCancellationAsync(ownerClient, cancelPath, winnerKey, body);
            var changedReplay = await PostCancellationAsync(ownerClient, cancelPath, winnerKey,
                body with { ExternalReference = "changed-reference" });
            var foreign = await PostCancellationAsync(foreignClient, cancelPath, "foreign-cancel", body);
            var noScope = await PostCancellationAsync(noCancelClient, cancelPath, "no-scope-cancel", body);

            Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
            Assert.Equal(await winner.Content.ReadAsStringAsync(), await replay.Content.ReadAsStringAsync());
            Assert.Equal(HttpStatusCode.Conflict, changedReplay.StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, foreign.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, noScope.StatusCode);
            using (var response = JsonDocument.Parse(await replay.Content.ReadAsStringAsync()))
            {
                Assert.Equal(missionId, response.RootElement.GetProperty("mission_id").GetString());
                Assert.Equal("CANCELLED", response.RootElement.GetProperty("status").GetString());
            }

            var late = await PostCancellationAsync(ownerClient, cancelPath, "late-cancel-key",
                body with { ExternalReference = "late-cancel" });
            Assert.Equal(HttpStatusCode.Conflict, late.StatusCode);
            using (var error = JsonDocument.Parse(await late.Content.ReadAsStringAsync()))
            {
                var details = error.RootElement.GetProperty("error");
                Assert.Equal("CANCELLATION_NOT_ALLOWED", details.GetProperty("code").GetString());
                Assert.Equal("CANCELLED", details.GetProperty("current_status").GetString());
            }

            var timeline = await ownerClient.GetAsync($"/v1/missions/{missionId}/timeline");
            var timelineJson = await timeline.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, timeline.StatusCode);
            Assert.DoesNotContain("cancel-order-1", timelineJson, StringComparison.Ordinal);
            using (var timelineDocument = JsonDocument.Parse(timelineJson))
            {
                var events = timelineDocument.RootElement.GetProperty("events");
                Assert.Equal(2, events.GetArrayLength());
                Assert.Equal("mission.cancelled", events[1].GetProperty("event_type").GetString());
            }

            await using var connection = await dataSource.OpenConnectionAsync();
            await using var count = new NpgsqlCommand("""
                SELECT count(*) FROM outbox_events
                WHERE customer_id = @customer_id AND aggregate_type = 'mission'
                  AND event_type = 'mission.cancelled';
                """, connection);
            count.Parameters.AddWithValue("customer_id", customer.CustomerId);
            Assert.Equal(1L, await count.ExecuteScalarAsync());
        }
        finally
        {
            await using var admin = new NpgsqlConnection(adminConnectionString);
            await admin.OpenAsync();
            await using var drop = new NpgsqlCommand($"DROP SCHEMA {schema} CASCADE;", admin);
            await drop.ExecuteNonQueryAsync();
        }
    }

    [Fact]
    public async Task Confirmation_creates_one_tenant_scoped_mission_and_outbox_event_and_replays_exact_request()
    {
        var connectionString = Environment.GetEnvironmentVariable("MONO_TEST_DATABASE");
        if (string.IsNullOrWhiteSpace(connectionString))
            return;

        await using var dataSource = NpgsqlDataSource.Create(connectionString);
        await ApplyMigrationsAsync(dataSource);

        var customer = Customer.Create("Mission Confirmation Test", "ACTIVE");
        var otherCustomer = Customer.Create("Other Mission Confirmation Test", "ACTIVE");
        await InsertCustomerAsync(dataSource, customer);
        await InsertCustomerAsync(dataSource, otherCustomer);
        var branch = Branch.Create(customer.CustomerId, "Confirmation Branch", "ACTIVE");
        var branches = new CustomerBranchRepository(dataSource, new FixedCustomerContext(customer.CustomerId));
        await branches.CreateBranchAsync(branch);

        var requestInput = new DeliveryRequestInput
        {
            ExternalReference = "CONFIRM-ORDER-1",
            BranchId = branch.BranchId,
            Pickup = new DeliveryLocationInput { AddressText = "Pickup" },
            Dropoff = new DeliveryLocationInput { AddressText = "Dropoff" },
            Shipment = new DeliveryShipmentInput { ShipmentModel = "BAG_BASED", BagCount = 1, LoadClass = "S" },
            RequestedService = "URBAN_DELIVERY",
            RequestedPriority = "STANDARD"
        };
        var deliveryRequests = new PostgresDeliveryRequestRepository(dataSource, new FixedCustomerContext(customer.CustomerId));
        await using var ownerFactory = CreateFactory(dataSource, customer.CustomerId, ["delivery-requests.write", "delivery-requests.read"]);
        await using var otherFactory = CreateFactory(dataSource, otherCustomer.CustomerId, ["delivery-requests.write", "delivery-requests.read"]);
        await using var readOnlyFactory = CreateFactory(dataSource, customer.CustomerId, ["delivery-requests.read"]);
        using var ownerClient = ownerFactory.CreateClient();
        using var otherClient = otherFactory.CreateClient();
        using var readOnlyClient = readOnlyFactory.CreateClient();
        ownerClient.DefaultRequestHeaders.Add(MonoApiKeyDefaults.HeaderName, ApiKey);
        otherClient.DefaultRequestHeaders.Add(MonoApiKeyDefaults.HeaderName, ApiKey);
        readOnlyClient.DefaultRequestHeaders.Add(MonoApiKeyDefaults.HeaderName, ApiKey);

        using var intakeRequest = new HttpRequestMessage(HttpMethod.Post, "/v1/delivery-requests")
        {
            Content = JsonContent.Create(requestInput)
        };
        intakeRequest.Headers.Add("Idempotency-Key", "confirm-intake-1");
        using var intakeResponse = await ownerClient.SendAsync(intakeRequest);
        Assert.Equal(HttpStatusCode.OK, intakeResponse.StatusCode);
        var created = await intakeResponse.Content.ReadFromJsonAsync<DeliveryRequestResponse>();
        Assert.NotNull(created);
        Assert.Equal("RECEIVED", created.Status);
        Assert.Equal("CoordinatesPending", created.RouteLocationCoordinatesStatus);

        var operationsRequests = new PostgresDeliveryRequestOperationsService(dataSource);
        var beforeConfirmation = await operationsRequests.FindByIdAsync(created.DeliveryRequestId);
        Assert.NotNull(beforeConfirmation);
        Assert.Equal(customer.CustomerId, beforeConfirmation.CustomerId);
        Assert.Equal(branch.BranchId, beforeConfirmation.BranchId);
        Assert.Equal(requestInput.ExternalReference, beforeConfirmation.ExternalReference);
        Assert.Equal("RECEIVED", beforeConfirmation.Status);
        Assert.Null(beforeConfirmation.MissionId);

        // A standalone shop without a configured distance-evidence source must not
        // receive a quote. The new synthetic tenant has no source or external provider.
        var quotePath = $"/v1/delivery-requests/{created.DeliveryRequestId}/quote";
        using var unverifiedQuote = new HttpRequestMessage(HttpMethod.Post, quotePath)
        {
            Content = JsonContent.Create(new
            {
                expires_at = DateTimeOffset.UtcNow.AddMinutes(15),
                distance_evidence = new
                {
                    evidence_id = "standalone-fixture-unverified-distance",
                    observed_at = DateTimeOffset.UtcNow.AddMinutes(-1),
                    distance_meters = 2500m,
                    source_id = "standalone-fixture-not-provisioned",
                    source_attestation = "unverified-fixture-only"
                }
            })
        };
        unverifiedQuote.Headers.Add("Idempotency-Key", "standalone-unverified-quote");
        using var deniedQuoteResponse = await ownerClient.SendAsync(unverifiedQuote);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, deniedQuoteResponse.StatusCode);
        using var deniedQuote = JsonDocument.Parse(await deniedQuoteResponse.Content.ReadAsStringAsync());
        Assert.Equal("QUOTE_EVIDENCE_UNVERIFIED",
            deniedQuote.RootElement.GetProperty("error").GetProperty("code").GetString());
        using var absentQuoteResponse = await ownerClient.GetAsync(quotePath);
        Assert.Equal(HttpStatusCode.NotFound, absentQuoteResponse.StatusCode);

        // Seed quote/promise fixtures to test only the authorized confirmation and
        // operations handoff, not tariff, routing, or promise issuance.

        var quoteId = "qte_0123456789abcdef0123456789abcdef";
        var promiseId = "prm_0123456789abcdef0123456789abcdef";
        var committedAt = DateTimeOffset.UtcNow.AddHours(2);
        await InsertQuoteAsync(dataSource, customer.CustomerId, created.DeliveryRequestId, quoteId);
        await InsertQuoteOutboxEventAsync(dataSource, customer.CustomerId, created.DeliveryRequestId,
            quoteId, 1, DateTimeOffset.UtcNow.AddMinutes(-3));
        var expiredQuoteId = "qte_ffffffffffffffffffffffffffffffff";
        await InsertQuoteAsync(dataSource, customer.CustomerId, created.DeliveryRequestId, expiredQuoteId,
            2, DateTimeOffset.UtcNow.AddMinutes(-1));
        await InsertQuoteOutboxEventAsync(dataSource, customer.CustomerId, created.DeliveryRequestId,
            expiredQuoteId, 2, DateTimeOffset.UtcNow.AddMinutes(-2));
        await InsertPromiseAsync(dataSource, customer.CustomerId, created.DeliveryRequestId, promiseId, committedAt);
        await InsertPromiseOutboxEventAsync(dataSource, customer.CustomerId,
            created.DeliveryRequestId, promiseId, DateTimeOffset.UtcNow.AddMinutes(-1));

        var path = $"/v1/delivery-requests/{created.DeliveryRequestId}/confirm";
        var body = new MissionConfirmationInput(quoteId, 1);
        var first = await PostAsync(ownerClient, path, "confirm-mission-1", body);
        var firstJson = await first.Content.ReadAsStringAsync();
        var replay = await PostAsync(ownerClient, path, "confirm-mission-1", body);
        var replayJson = await replay.Content.ReadAsStringAsync();
        var changedReplay = await PostAsync(ownerClient, path, "confirm-mission-1", body with { PromiseVersion = 2 });
        var foreignTenant = await PostAsync(otherClient, path, "foreign-confirm", body);
        var readOnly = await PostAsync(readOnlyClient, path, "read-only-confirm", body);
        var invalidPromise = await PostAsync(ownerClient, path, "invalid-promise", body with { PromiseVersion = 3 });
        var invalidQuote = await PostAsync(ownerClient, path, "invalid-quote", body with { QuoteId = "qte_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
        var expiredQuote = await PostAsync(ownerClient, path, "expired-quote", body with { QuoteId = expiredQuoteId });

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        using var firstDocument = JsonDocument.Parse(firstJson);
        var mission = firstDocument.RootElement;
        var missionId = mission.GetProperty("mission_id").GetString();
        Assert.StartsWith("mis_", missionId, StringComparison.Ordinal);
        var missionResponse = await ownerClient.GetAsync($"/v1/missions/{missionId}");
        var foreignMissionResponse = await otherClient.GetAsync($"/v1/missions/{missionId}");
        var timelineResponse = await ownerClient.GetAsync($"/v1/missions/{missionId}/timeline");
        var foreignTimelineResponse = await otherClient.GetAsync($"/v1/missions/{missionId}/timeline");
        var requestTimelinePath = $"/v1/delivery-requests/{created.DeliveryRequestId}/timeline";
        var requestTimelineResponse = await ownerClient.GetAsync(requestTimelinePath);
        var foreignRequestTimelineResponse = await otherClient.GetAsync(requestTimelinePath);
        var readOnlyRequestTimelineResponse = await readOnlyClient.GetAsync(requestTimelinePath);
        var unknownRequestTimelineResponse = await ownerClient.GetAsync(
            "/v1/delivery-requests/drq_00000000000000000000000000000000/timeline");
        Assert.Equal(created.DeliveryRequestId, mission.GetProperty("delivery_request_id").GetString());
        Assert.Equal(quoteId, mission.GetProperty("quote_id").GetString());
        Assert.Equal(promiseId, mission.GetProperty("promise_id").GetString());
        Assert.Equal(1, mission.GetProperty("promise_version").GetInt32());
        Assert.Equal("PROMISED", mission.GetProperty("status").GetString());
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        using var replayDocument = JsonDocument.Parse(replayJson);
        Assert.Equal(missionId, replayDocument.RootElement.GetProperty("mission_id").GetString());
        Assert.Equal(HttpStatusCode.Conflict, changedReplay.StatusCode);
        Assert.Equal(HttpStatusCode.OK, missionResponse.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, foreignMissionResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, timelineResponse.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, foreignTimelineResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, requestTimelineResponse.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, foreignRequestTimelineResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, readOnlyRequestTimelineResponse.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, unknownRequestTimelineResponse.StatusCode);
        var requestTimelineJson = await requestTimelineResponse.Content.ReadAsStringAsync();
        using var requestTimelineDocument = JsonDocument.Parse(requestTimelineJson);
        var requestTimeline = requestTimelineDocument.RootElement;
        var requestEvents = requestTimeline.GetProperty("events");
        Assert.Equal(created.DeliveryRequestId, requestTimeline.GetProperty("delivery_request_id").GetString());
        Assert.Equal(4, requestEvents.GetArrayLength());
        Assert.Equal("quote.issued", requestEvents[0].GetProperty("event_type").GetString());
        Assert.Equal("quote", requestEvents[0].GetProperty("aggregate_type").GetString());
        Assert.Equal(1, requestEvents[0].GetProperty("sequence").GetInt64());
        Assert.Equal("quote.issued", requestEvents[1].GetProperty("event_type").GetString());
        Assert.Equal("quote", requestEvents[1].GetProperty("aggregate_type").GetString());
        Assert.Equal(2, requestEvents[1].GetProperty("sequence").GetInt64());
        Assert.Equal("promise.committed", requestEvents[2].GetProperty("event_type").GetString());
        Assert.Equal("promise", requestEvents[2].GetProperty("aggregate_type").GetString());
        Assert.Equal(1, requestEvents[2].GetProperty("sequence").GetInt64());
        Assert.Equal("mission.created", requestEvents[3].GetProperty("event_type").GetString());
        Assert.Equal("mission", requestEvents[3].GetProperty("aggregate_type").GetString());
        Assert.Equal(1, requestEvents[3].GetProperty("sequence").GetInt64());
        Assert.True(
            requestEvents[0].GetProperty("occurred_at").GetDateTimeOffset() <=
            requestEvents[1].GetProperty("occurred_at").GetDateTimeOffset());
        Assert.True(
            requestEvents[1].GetProperty("occurred_at").GetDateTimeOffset() <=
            requestEvents[2].GetProperty("occurred_at").GetDateTimeOffset());
        Assert.True(
            requestEvents[2].GetProperty("occurred_at").GetDateTimeOffset() <=
            requestEvents[3].GetProperty("occurred_at").GetDateTimeOffset());
        Assert.DoesNotContain("data", requestTimelineJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("reason_codes", requestTimelineJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Pickup", requestTimelineJson, StringComparison.Ordinal);
        var secondRequestInput = requestInput with { ExternalReference = "CONFIRM-ORDER-2" };
        var secondRequest = await deliveryRequests.CreateOrReplayAsync(
            branch.BranchId, secondRequestInput.ExternalReference, "confirm-intake-2", secondRequestInput.ToCanonicalJson());
        var noEventTimelineResponse = await ownerClient.GetAsync(
            $"/v1/delivery-requests/{secondRequest.DeliveryRequestId}/timeline");
        Assert.Equal(HttpStatusCode.OK, noEventTimelineResponse.StatusCode);
        using (var noEventTimeline = JsonDocument.Parse(await noEventTimelineResponse.Content.ReadAsStringAsync()))
        {
            Assert.Empty(noEventTimeline.RootElement.GetProperty("events").EnumerateArray());
        }

        var secondQuoteId = "qte_22222222222222222222222222222222";
        var secondPromiseId = "prm_22222222222222222222222222222222";
        await InsertQuoteAsync(dataSource, customer.CustomerId, secondRequest.DeliveryRequestId, secondQuoteId);
        await InsertPromiseAsync(dataSource, customer.CustomerId, secondRequest.DeliveryRequestId,
            secondPromiseId, committedAt.AddHours(1), "decision-confirm-2");
        var secondMissionResponse = await PostAsync(
            ownerClient,
            $"/v1/delivery-requests/{secondRequest.DeliveryRequestId}/confirm",
            "confirm-mission-2",
            new MissionConfirmationInput(secondQuoteId, 1));
        Assert.Equal(HttpStatusCode.OK, secondMissionResponse.StatusCode);

        var operations = new PostgresMissionOperationsService(dataSource);
        var operationsFirstPage = await operations.ListAsync(1, "PROMISED", "confirm-order-", null, null, null);
        Assert.NotNull(operationsFirstPage);
        Assert.Single(operationsFirstPage.Items);
        Assert.NotNull(operationsFirstPage.NextCursor);
        var operationsSecondPage = await operations.ListAsync(
            1, "PROMISED", "confirm-order-", null, null, operationsFirstPage.NextCursor);
        Assert.NotNull(operationsSecondPage);
        Assert.Single(operationsSecondPage.Items);
        Assert.NotEqual(operationsFirstPage.Items[0].MissionId, operationsSecondPage.Items[0].MissionId);
        Assert.Null(await operations.ListAsync(1, "SETTLED", "confirm-order-", null, null, operationsFirstPage.NextCursor));
        var exactOrderSearch = await operations.ListAsync(50, null, "confirm-order-1", null, null, null);
        Assert.NotNull(exactOrderSearch);
        Assert.Single(exactOrderSearch.Items);
        Assert.Equal(created.DeliveryRequestId, exactOrderSearch.Items[0].DeliveryRequestId);
        var futureOnlySearch = await operations.ListAsync(
            50, null, null, DateTimeOffset.UtcNow.AddDays(1), null, null);
        Assert.NotNull(futureOnlySearch);
        Assert.Empty(futureOnlySearch.Items);

        var operationsMission = await operations.FindByIdAsync(missionId!);
        Assert.NotNull(operationsMission);
        Assert.Equal(customer.CustomerId, operationsMission.CustomerId);
        Assert.Equal(created.DeliveryRequestId, operationsMission.DeliveryRequestId);
        Assert.Equal("PROMISED", operationsMission.Status);
        var afterConfirmation = await operationsRequests.FindByIdAsync(created.DeliveryRequestId);
        Assert.NotNull(afterConfirmation);
        Assert.Equal(beforeConfirmation.ExternalReference, afterConfirmation.ExternalReference);
        Assert.Equal(missionId, afterConfirmation.MissionId);
        Assert.Equal("PROMISED", afterConfirmation.MissionStatus);
        var operationsTimeline = await operations.FindTimelineAsync(missionId!);
        Assert.NotNull(operationsTimeline);
        Assert.Single(operationsTimeline.Events);
        Assert.Equal("mission.created", operationsTimeline.Events[0].EventType);

        var historyResponse = await ownerClient.GetAsync("/v1/missions?page_size=1");
        var invalidHistoryPage = await ownerClient.GetAsync("/v1/missions?page_size=101");
        Assert.Equal(HttpStatusCode.OK, historyResponse.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, invalidHistoryPage.StatusCode);
        var historyJson = await historyResponse.Content.ReadAsStringAsync();
        using var historyDocument = JsonDocument.Parse(historyJson);
        var history = historyDocument.RootElement;
        Assert.Single(history.GetProperty("items").EnumerateArray());
        var historyCursor = history.GetProperty("next_cursor").GetString();
        Assert.NotNull(historyCursor);
        var nextHistoryResponse = await ownerClient.GetAsync($"/v1/missions?page_size=1&cursor={historyCursor}");
        var foreignHistoryResponse = await otherClient.GetAsync("/v1/missions");
        var foreignCursorResponse = await otherClient.GetAsync($"/v1/missions?cursor={historyCursor}");
        Assert.Equal(HttpStatusCode.OK, nextHistoryResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, foreignHistoryResponse.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, foreignCursorResponse.StatusCode);
        var nextHistoryJson = await nextHistoryResponse.Content.ReadAsStringAsync();
        using var nextHistoryDocument = JsonDocument.Parse(nextHistoryJson);
        var nextHistory = nextHistoryDocument.RootElement;
        Assert.Single(nextHistory.GetProperty("items").EnumerateArray());
        Assert.Null(nextHistory.GetProperty("next_cursor").GetString());
        Assert.NotEqual(history.GetProperty("items")[0].GetProperty("mission_id").GetString(),
            nextHistory.GetProperty("items")[0].GetProperty("mission_id").GetString());
        Assert.Empty(JsonDocument.Parse(await foreignHistoryResponse.Content.ReadAsStringAsync())
            .RootElement.GetProperty("items").EnumerateArray());
        Assert.DoesNotContain("Pickup", historyJson, StringComparison.Ordinal);
        Assert.DoesNotContain("Dropoff", historyJson, StringComparison.Ordinal);
        var timelineJson = await timelineResponse.Content.ReadAsStringAsync();
        using var timelineDocument = JsonDocument.Parse(timelineJson);
        var timeline = timelineDocument.RootElement;
        Assert.Equal(missionId, timeline.GetProperty("mission_id").GetString());
        Assert.Single(timeline.GetProperty("events").EnumerateArray());
        Assert.Equal("mission.created", timeline.GetProperty("events")[0].GetProperty("event_type").GetString());
        Assert.Equal(1, timeline.GetProperty("events")[0].GetProperty("sequence").GetInt64());
        Assert.DoesNotContain("Pickup", timelineJson, StringComparison.Ordinal);
        Assert.DoesNotContain("Dropoff", timelineJson, StringComparison.Ordinal);
        var missionJson = await missionResponse.Content.ReadAsStringAsync();
        Assert.DoesNotContain("Pickup", missionJson, StringComparison.Ordinal);
        Assert.DoesNotContain("Dropoff", missionJson, StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.NotFound, foreignTenant.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, readOnly.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, invalidPromise.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, invalidQuote.StatusCode);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, expiredQuote.StatusCode);

        await using var connection = await dataSource.OpenConnectionAsync();
        await using var countCommand = new NpgsqlCommand("""
            SELECT
              (SELECT count(*) FROM missions WHERE customer_id = @customer_id AND delivery_request_id = @request_id),
              (SELECT count(*) FROM mission_confirmation_idempotency
               WHERE customer_id = @customer_id AND delivery_request_id = @request_id),
              (SELECT count(*) FROM outbox_events
               WHERE customer_id = @customer_id AND aggregate_type = 'mission'
                 AND aggregate_id = (
                   SELECT mission_id FROM missions
                   WHERE customer_id = @customer_id AND delivery_request_id = @request_id)
                 AND event_type = 'mission.created');
            """, connection);
        countCommand.Parameters.AddWithValue("customer_id", customer.CustomerId);
        countCommand.Parameters.AddWithValue("request_id", created.DeliveryRequestId);
        await using var counts = await countCommand.ExecuteReaderAsync();
        Assert.True(await counts.ReadAsync());
        Assert.Equal(1L, counts.GetInt64(0));
        Assert.Equal(1L, counts.GetInt64(1));
        Assert.Equal(1L, counts.GetInt64(2));
    }

    private static async Task<HttpResponseMessage> PostCancellationAsync(
        HttpClient client, string path, string idempotencyKey, MissionCancellationInput body)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = JsonContent.Create(body)
        };
        request.Headers.Add("Idempotency-Key", idempotencyKey);
        return await client.SendAsync(request);
    }

    private static async Task<HttpResponseMessage> PostAsync(
        HttpClient client, string path, string idempotencyKey, MissionConfirmationInput body)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = JsonContent.Create(body)
        };
        request.Headers.Add("Idempotency-Key", idempotencyKey);
        return await client.SendAsync(request);
    }

    private static WebApplicationFactory<Program> CreateFactory(
        NpgsqlDataSource dataSource,
        string customerId,
        IReadOnlyList<string> scopes) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<NpgsqlDataSource>();
                services.AddSingleton(dataSource);
                // Keep all provider/background workers out of the disposable HTTP fixture.
                foreach (var registration in services.Where(d =>
                    d.ServiceType == typeof(Microsoft.Extensions.Hosting.IHostedService) &&
                    d.ImplementationType?.Assembly == typeof(Program).Assembly).ToArray())
                    services.Remove(registration);
                services.RemoveAll<IApiKeyCredentialStore>();
                services.AddSingleton<IApiKeyCredentialStore>(new FixedCredentialStore(
                    new ApiKeyCredential(
                        "key_0123456789abcdef",
                        customerId,
                        ApiKeyCredentialVerifier.ComputeHash(ApiKey),
                        DateTimeOffset.UtcNow.AddHours(1),
                        null,
                        true,
                        scopes)));
            }));

    private sealed record FixedCustomerContext(string CustomerId) : ICustomerContext;

    private sealed class FixedCredentialStore(ApiKeyCredential credential) : IApiKeyCredentialStore
    {
        public Task<ApiKeyCredential?> FindAsync(string keyId, CancellationToken cancellationToken) =>
            Task.FromResult<ApiKeyCredential?>(keyId == credential.KeyId ? credential : null);
    }

    private static async Task InsertCustomerAsync(NpgsqlDataSource dataSource, Customer customer)
    {
        await using var connection = await dataSource.OpenConnectionAsync();
        await using var command = new NpgsqlCommand("""
            INSERT INTO customers (customer_id, legal_name, status, created_at)
            VALUES (@customer_id, @legal_name, @status, @created_at);
            """, connection);
        command.Parameters.AddWithValue("customer_id", customer.CustomerId);
        command.Parameters.AddWithValue("legal_name", customer.LegalName);
        command.Parameters.AddWithValue("status", customer.Status);
        command.Parameters.AddWithValue("created_at", customer.CreatedAt);
        await command.ExecuteNonQueryAsync();
    }

    private static async Task InsertQuoteAsync(
        NpgsqlDataSource dataSource, string customerId, string requestId, string quoteId,
        int version = 1, DateTimeOffset? expiresAt = null)
    {
        await using var connection = await dataSource.OpenConnectionAsync();
        await using var command = new NpgsqlCommand("""
            INSERT INTO delivery_quote_versions (
                customer_id, delivery_request_id, quote_id, version, issued_at, expires_at,
                snapshot_hash, snapshot, created_at)
            VALUES (@customer_id, @request_id, @quote_id, @version, @issued_at, @expires_at,
                @hash, '{}'::jsonb, @issued_at);
            """, connection);
        command.Parameters.AddWithValue("customer_id", customerId);
        command.Parameters.AddWithValue("request_id", requestId);
        command.Parameters.AddWithValue("quote_id", quoteId);
        command.Parameters.AddWithValue("version", version);
        command.Parameters.AddWithValue("issued_at", DateTimeOffset.UtcNow.AddMinutes(-2));
        command.Parameters.AddWithValue("expires_at", expiresAt ?? DateTimeOffset.UtcNow.AddMinutes(10));
        command.Parameters.AddWithValue("hash", new string('a', 64));
        await command.ExecuteNonQueryAsync();
    }

    private static async Task InsertPromiseAsync(
        NpgsqlDataSource dataSource, string customerId, string requestId, string promiseId,
        DateTimeOffset committedAt, string decisionId = "decision-confirm-1")
    {
        await using var connection = await dataSource.OpenConnectionAsync();
        await using (var promise = new NpgsqlCommand("""
            INSERT INTO promises (
                promise_id, customer_id, delivery_request_id, current_version, latest_decision_id,
                committed_delivery_at, outcome, safety_buffer_ticks, safety_buffer_policy_version,
                policy_versions, reason_codes, updated_at)
            VALUES (@promise_id, @customer_id, @request_id, 1, @decision_id,
                @committed_at, 'ACCEPTED', 0, 'test-policy', '{}'::jsonb, '[]'::jsonb, @committed_at);
            """, connection))
        {
            promise.Parameters.AddWithValue("promise_id", promiseId);
            promise.Parameters.AddWithValue("customer_id", customerId);
            promise.Parameters.AddWithValue("request_id", requestId);
            promise.Parameters.AddWithValue("committed_at", committedAt);
            promise.Parameters.AddWithValue("decision_id", decisionId);
            await promise.ExecuteNonQueryAsync();
        }

        await using var version = new NpgsqlCommand("""
            INSERT INTO promise_versions (
                promise_id, customer_id, version, decision_id, proposal_hash, proposal, event_id, created_at)
            VALUES (@promise_id, @customer_id, 1, @decision_id, @hash,
                jsonb_build_object('delivery_request_id', @request_id), @event_id, @created_at);
            """, connection);
        version.Parameters.AddWithValue("promise_id", promiseId);
        version.Parameters.AddWithValue("customer_id", customerId);
        version.Parameters.AddWithValue("request_id", requestId);
        version.Parameters.AddWithValue("hash", new string('b', 64));
        version.Parameters.AddWithValue("event_id", $"evt_{Guid.NewGuid():N}");
        version.Parameters.AddWithValue("created_at", committedAt);
        version.Parameters.AddWithValue("decision_id", decisionId);
        await version.ExecuteNonQueryAsync();
    }

    private static async Task InsertQuoteOutboxEventAsync(
        NpgsqlDataSource dataSource,
        string customerId,
        string requestId,
        string quoteId,
        int version,
        DateTimeOffset occurredAt)
    {
        await using var connection = await dataSource.OpenConnectionAsync();
        await using var command = new NpgsqlCommand("""
            INSERT INTO outbox_events (
                event_id, event_type, event_version, occurred_at, producer, correlation_id,
                causation_id, customer_id, aggregate_type, aggregate_id, sequence, data, created_at)
            VALUES (
                @event_id, 'quote.issued', 1, @occurred_at, 'test', @correlation_id,
                NULL, @customer_id, 'quote', @quote_id, @sequence,
                jsonb_build_object(
                    'quote_id', @quote_id,
                    'delivery_request_id', @request_id,
                    'version', @sequence),
                @occurred_at);
            """, connection);
        command.Parameters.AddWithValue("event_id", $"evt_{Guid.NewGuid():N}");
        command.Parameters.AddWithValue("occurred_at", occurredAt);
        command.Parameters.AddWithValue("correlation_id", requestId);
        command.Parameters.AddWithValue("customer_id", customerId);
        command.Parameters.AddWithValue("quote_id", quoteId);
        command.Parameters.AddWithValue("sequence", version);
        command.Parameters.AddWithValue("request_id", requestId);
        await command.ExecuteNonQueryAsync();
    }

    private static async Task InsertPromiseOutboxEventAsync(
        NpgsqlDataSource dataSource,
        string customerId,
        string requestId,
        string promiseId,
        DateTimeOffset occurredAt)
    {
        await using var connection = await dataSource.OpenConnectionAsync();
        await using var command = new NpgsqlCommand("""
            INSERT INTO outbox_events (
                event_id, event_type, event_version, occurred_at, producer, correlation_id,
                causation_id, customer_id, aggregate_type, aggregate_id, sequence, data, created_at)
            VALUES (
                @event_id, 'promise.committed', 1, @occurred_at, 'test', @correlation_id,
                NULL, @customer_id, 'promise', @promise_id, 1,
                jsonb_build_object(
                    'promise_id', @promise_id,
                    'delivery_request_id', @request_id,
                    'version', 1,
                    'outcome', 'ACCEPTED'),
                @occurred_at);
            """, connection);
        command.Parameters.AddWithValue("event_id", $"evt_{Guid.NewGuid():N}");
        command.Parameters.AddWithValue("occurred_at", occurredAt);
        command.Parameters.AddWithValue("correlation_id", $"decision-{Guid.NewGuid():N}");
        command.Parameters.AddWithValue("customer_id", customerId);
        command.Parameters.AddWithValue("promise_id", promiseId);
        command.Parameters.AddWithValue("request_id", requestId);
        await command.ExecuteNonQueryAsync();
    }

    private static async Task ApplyMigrationsAsync(
        NpgsqlDataSource dataSource, bool includeMissionLifecycle = false)
    {
        var assembly = typeof(MissionConfirmationEndpointTests).Assembly;
        var migrationResources = new List<string>
                 {
                     "Mono.Api.Tests.Migrations.001_customer_branch.sql",
                     "Mono.Api.Tests.Migrations.003_delivery_request_intake.sql",
                     "Mono.Api.Tests.Migrations.018_promise_commit.sql",
                     "Mono.Api.Tests.Migrations.019_delivery_quote_versions.sql",
                     "Mono.Api.Tests.Migrations.020_delivery_quote_issuance_idempotency.sql",
                     "Mono.Api.Tests.Migrations.021_mission_confirmation.sql",
                     "Mono.Api.Tests.Migrations.028_quote_issued_event.sql",
                 };
        if (includeMissionLifecycle)
            migrationResources.Add("Mono.Api.Tests.Migrations.032_mission_lifecycle.sql");

        foreach (var resourceName in migrationResources)
        {
            await using var stream = assembly.GetManifestResourceStream(resourceName)
                ?? throw new InvalidOperationException("Missing embedded migration resource: " + resourceName);
            using var reader = new StreamReader(stream);
            var sql = await reader.ReadToEndAsync();
            await using var connection = await dataSource.OpenConnectionAsync();
            await using var command = new NpgsqlCommand(sql, connection);
            await command.ExecuteNonQueryAsync();
        }
    }
}
