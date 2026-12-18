import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('merchant portal delivery flow', () => {
  it('shows a clearly labeled local preview and keeps its sample delivery out of the API', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'مشاهدهٔ نسخهٔ نمایشی' }))
    expect(screen.getByText('محیط نمایشی · داده‌های ساختگی')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'داشبورد کسب‌وکار' })).toBeInTheDocument()

    await user.click(screen.getAllByRole('button', { name: 'ارسال جدید' })[0])
    await user.clear(screen.getByLabelText('شناسه سفارش داخلی'))
    await user.type(screen.getByLabelText('شناسه سفارش داخلی'), 'ORD-TEST')
    await user.click(screen.getByRole('button', { name: 'تأیید و ثبت ارسال' }))

    expect(await screen.findByText('ORD-TEST')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('فقط در همین پیش‌نمایش')
    expect(fetchMock).not.toHaveBeenCalled()
    await user.click(screen.getAllByRole('button', { name: 'جزئیات' })[0])
    expect(screen.getByText('جزئیات ارسال', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.getAllByText('فروشگاه سپهر • محیط نمایشی').length).toBeGreaterThan(0)
    expect(screen.getByRole('img', { name: 'مسیر نمونه از شعبهٔ ونک تا مقصد گیرنده' })).toBeInTheDocument()
  })

  it('renders the business dashboard tools from real account data and supports quick tracking', async () => {
    const branchId = `br_${'c'.repeat(32)}`
    const requestId = `drq_${'d'.repeat(32)}`
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/v1/branches') {
        return new Response(JSON.stringify({ branches: [{ branchId, name: 'شعبه ونک', address: 'تهران', latitude: 35.75, longitude: 51.41, zoneId: 'central', status: 'ACTIVE' }] }), { status: 200 })
      }
      if (url.startsWith('/v1/delivery-requests?page_size=25')) {
        return new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200 })
      }
      if (url === `/v1/delivery-requests/${requestId}`) {
        return new Response(JSON.stringify({ delivery_request_id: requestId, external_reference: 'ORDER-17', status: 'RECEIVED', created_at: '2026-10-23T10:00:00Z', mission_id: null, mission_status: null, committed_delivery_at: null, quote: null, promise: null }), { status: 200 })
      }
      if (url === `/v1/delivery-requests/${requestId}/timeline`) {
        return new Response(JSON.stringify({ delivery_request_id: requestId, events: [{ event_id: 'evt_001', event_type: 'quote.issued', sequence: 1, occurred_at: '2026-10-23T10:01:00Z' }] }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('کلید API'), 'customer-key-for-test')
    await user.click(screen.getByRole('button', { name: 'اتصال به پنل' }))
    expect(await screen.findByRole('heading', { name: 'وضعیت شعب' })).toBeInTheDocument()
    expect(screen.getByText('شعبه ونک')).toBeInTheDocument()
    expect(screen.getByText('ارسال شهری')).toBeInTheDocument()
    expect(screen.getByText('آخرین به‌روزرسانی')).toBeInTheDocument()
    expect(screen.getByText('گزارش استثناها در API این پنل موجود نیست')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /انتخاب شعبه/ })).toBeInTheDocument()

    await user.type(screen.getByLabelText('شناسهٔ ارسال یا مأموریت'), requestId)
    await user.click(screen.getByRole('button', { name: 'جست‌وجو' }))
    expect(await screen.findByRole('heading', { name: 'خلاصهٔ ارسال' })).toBeInTheDocument()
    expect(screen.getAllByText('ORDER-17').length).toBeGreaterThan(0)
    expect(screen.getByText('موقعیت و مسیر از API در دسترس نیست')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'باز کردن جزئیات ارسال' }))
    expect(await screen.findByRole('heading', { name: 'اطلاعات ارسال' })).toBeInTheDocument()
    expect(screen.getByText('مختصات مسیر در API مشتری موجود نیست')).toBeInTheDocument()
    expect(await screen.findByText('پیشنهاد قیمت ثبت شد')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith(`/v1/delivery-requests/${requestId}`, expect.objectContaining({ cache: 'no-store' }))
    expect(fetchMock).toHaveBeenCalledWith(`/v1/delivery-requests/${requestId}/timeline`, expect.objectContaining({ cache: 'no-store' }))
  })

  it.each(['ready', 'expired', 'foreign promise'])('keeps merchant confirmation explicit and tied to the exact offer (%s)', async (mode) => {
    const deliveryId = `drq_${'1'.repeat(32)}`
    const missionId = `mis_${'2'.repeat(32)}`
    const commitment = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const quote = {
      delivery_request_id: deliveryId, quote_id: 'quote-fixture', version: 3, is_expired: mode === 'expired',
      expires_at: new Date(Date.now() + (mode === 'expired' ? -60_000 : 60_000)).toISOString(), fare_toman: 30000,
    }
    const promise = {
      delivery_request_id: mode === 'foreign promise' ? `drq_${'3'.repeat(32)}` : deliveryId,
      promise_id: 'promise-fixture', version: 2, outcome: 'ACCEPTED', committed_delivery_at: commitment,
    }
    const confirms: { key: string | null; body: string }[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/v1/branches') return Response.json({ branches: [] })
      if (url === '/v1/delivery-requests?page_size=25') return Response.json({ items: [], next_cursor: null })
      if (url === `/v1/delivery-requests/${deliveryId}`) {
        const confirmed = confirms.length >= 2
        return Response.json({ delivery_request_id: deliveryId, external_reference: 'SHOP-ORDER-ONE', status: 'RECEIVED',
          created_at: '2026-10-23T10:00:00Z', mission_id: confirmed ? missionId : null,
          mission_status: confirmed ? 'PROMISED' : null, committed_delivery_at: confirmed ? commitment : null,
          quote, promise })
      }
      if (url === `/v1/delivery-requests/${deliveryId}/timeline`) return Response.json({ delivery_request_id: deliveryId, events: [] })
      if (url === `/v1/missions/${missionId}/timeline`) return Response.json({ mission_id: missionId, events: [] })
      if (url === `/v1/delivery-requests/${deliveryId}/confirm`) {
        expect(init?.method).toBe('POST')
        confirms.push({ key: new Headers(init?.headers).get('Idempotency-Key'), body: String(init?.body) })
        if (confirms.length === 1) return Response.json({ error: { message: 'پاسخ آزمایشی نرسید' } }, { status: 503 })
        return Response.json({ delivery_request_id: deliveryId, mission_id: missionId, quote_id: quote.quote_id,
          quote_version: quote.version, promise_id: promise.promise_id, promise_version: promise.version,
          status: 'PROMISED', committed_delivery_at: commitment })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('crypto', { randomUUID: () => 'fixed-confirmation-test-key' })
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('کلید API'), 'customer-key-for-test')
    await user.click(screen.getByRole('button', { name: 'اتصال به پنل' }))
    const tracking = await screen.findByLabelText('شناسهٔ ارسال یا مأموریت')
    await user.type(tracking, deliveryId)
    await user.click(screen.getByRole('button', { name: 'جست‌وجو' }))
    await user.click(await screen.findByRole('button', { name: 'باز کردن جزئیات ارسال' }))
    expect(await screen.findByRole('region', { name: 'قیمت و زمان پیشنهادی' })).toBeInTheDocument()
    expect(confirms).toHaveLength(0)
    if (mode !== 'ready') {
      expect(screen.queryByRole('button', { name: 'بررسی و تأیید پیشنهاد' })).not.toBeInTheDocument()
      return
    }

    await user.click(await screen.findByRole('button', { name: 'بررسی و تأیید پیشنهاد' }))
    expect(confirms).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: 'تأیید قیمت و زمان تحویل' }))
    expect(await screen.findByText('پاسخ آزمایشی نرسید')).toBeInTheDocument()
    expect(confirms).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'تأیید قیمت و زمان تحویل' }))
    expect(await screen.findByText(/تخصیص پیک هنوز تأیید نشده/)).toBeInTheDocument()
    expect(confirms).toHaveLength(2)
    expect(confirms[0].key).toBe('fixed-confirmation-test-key')
    expect(JSON.parse(confirms[0].body)).toEqual({ quote_id: quote.quote_id, promise_version: promise.version })
    expect(confirms[1]).toEqual(confirms[0])
    await waitFor(() => expect(screen.queryByRole('button', { name: 'بررسی و تأیید پیشنهاد' })).not.toBeInTheDocument())
  })

  it('keeps merchant tracking status and operations events bound to the selected delivery', async () => {
    const acceptedId = `drq_${'1'.repeat(32)}`
    const unavailableId = `drq_${'2'.repeat(32)}`
    const missionId = `mis_${'a'.repeat(32)}`
    const anotherMissionId = `mis_${'b'.repeat(32)}`
    const detail = {
      delivery_request_id: acceptedId, external_reference: 'FIXTURE-ACCEPTED',
      status: 'RECEIVED', created_at: '2026-10-23T10:00:00Z', mission_id: missionId,
      mission_status: 'SEARCHING_COURIER', committed_delivery_at: null, quote: null, promise: null,
    }
    const event = (event_id: string, event_type: string) => ({
      event_id, event_type, sequence: 1, occurred_at: '2026-10-23T10:01:00Z',
    })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/v1/branches') return Response.json({ branches: [] })
      if (url === '/v1/delivery-requests?page_size=25') return Response.json({ items: [], next_cursor: null })
      if (url === `/v1/delivery-requests/${acceptedId}`) return Response.json(detail)
      if (url === `/v1/delivery-requests/${acceptedId}/timeline`) {
        return Response.json({ delivery_request_id: acceptedId, events: [event('fixture_quote', 'quote.issued')] })
      }
      if (url === `/v1/missions/${missionId}/timeline`) {
        return Response.json({ mission_id: anotherMissionId, events: [event('fixture_other_mission', 'mission.delivered')] })
      }
      if (url === `/v1/delivery-requests/${unavailableId}`) return Response.json(detail)
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('کلید API'), 'customer-key-for-test')
    await user.click(screen.getByRole('button', { name: 'اتصال به پنل' }))
    const tracking = await screen.findByLabelText('شناسهٔ ارسال یا مأموریت')

    await user.type(tracking, acceptedId)
    await user.click(screen.getByRole('button', { name: 'جست‌وجو' }))
    expect(await screen.findByText('پیشنهاد قیمت ثبت شد')).toBeInTheDocument()
    expect(screen.queryByText('مرسوله تحویل شد')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'باز کردن جزئیات ارسال' }))
    expect(await screen.findByText(/بخشی از سابقهٔ ارسال/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'رهگیری سریع' }))
    const nextSearch = screen.getByLabelText('شناسهٔ ارسال یا مأموریت')
    await user.clear(nextSearch)
    await user.type(nextSearch, unavailableId)
    await user.click(screen.getByRole('button', { name: 'جست‌وجو' }))
    expect(await screen.findByText('پاسخ جزئیات به ارسال درخواستی تعلق ندارد.')).toBeInTheDocument()
    expect(screen.queryByText('FIXTURE-ACCEPTED')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'باز کردن جزئیات ارسال' })).not.toBeInTheDocument()
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain(`/v1/delivery-requests/${unavailableId}/timeline`)
  })

  it('filters the current API page and labels fields the list endpoint does not provide', async () => {
    const branchId = `br_${'e'.repeat(32)}`
    const items = [
      { delivery_request_id: `drq_${'1'.repeat(32)}`, external_reference: 'ORDER-100', status: 'RECEIVED', created_at: '2026-10-23T10:00:00Z', mission_id: `mis_${'a'.repeat(32)}`, mission_status: 'COURIER_ASSIGNED', committed_delivery_at: '2026-10-23T10:30:00Z' },
      { delivery_request_id: `drq_${'2'.repeat(32)}`, external_reference: 'ORDER-200', status: 'RECEIVED', created_at: '2026-10-22T10:00:00Z', mission_id: null, mission_status: null, committed_delivery_at: null },
    ]
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/v1/branches') return new Response(JSON.stringify({ branches: [{ branchId, name: 'شعبه ونک', address: 'تهران', latitude: 35.75, longitude: 51.41, zoneId: 'central', status: 'ACTIVE' }] }), { status: 200 })
      if (url.startsWith('/v1/delivery-requests?page_size=25')) return new Response(JSON.stringify({ items, next_cursor: null }), { status: 200 })
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('کلید API'), 'customer-key-for-test')
    await user.click(screen.getByRole('button', { name: 'اتصال به پنل' }))
    await user.click(await screen.findByRole('button', { name: 'ارسال‌ها' }))
    expect(screen.getByText('ارسال در این صفحه')).toBeInTheDocument()
    expect(screen.getByLabelText('فیلتر شعبه در دسترس نیست')).toBeDisabled()
    expect(screen.getAllByText('در API فهرست نیست')).toHaveLength(4)
    await user.type(screen.getByLabelText('جست‌وجو در صفحهٔ جاری'), 'ORDER-100')
    await user.click(screen.getByRole('button', { name: 'اعمال فیلتر' }))
    expect(screen.getByRole('row', { name: /ORDER-100/ })).toBeInTheDocument()
    expect(screen.queryByRole('row', { name: /ORDER-200/ })).not.toBeInTheDocument()
    expect(screen.getByText(/جست‌وجو و فیلتر تاریخ فقط روی صفحهٔ دریافت‌شده اعمال می‌شوند/)).toBeInTheDocument()
  })

  it('connects with a customer token and creates a scoped, idempotent delivery request', async () => {
    const branchId = `br_${'a'.repeat(32)}`
    const requestId = `drq_${'b'.repeat(32)}`
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/v1/branches') {
        return new Response(JSON.stringify({ branches: [{ branchId, name: 'شعبه ونک', address: 'تهران', latitude: 35.75, longitude: 51.41, zoneId: 'central', status: 'ACTIVE' }] }), { status: 200 })
      }
      if (url.startsWith('/v1/delivery-requests?page_size=25')) {
        return new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200 })
      }
      if (url === '/v1/delivery-requests' && init?.method === 'POST') {
        return new Response(JSON.stringify({ delivery_request_id: requestId, status: 'RECEIVED', route_location_coordinates_status: 'CoordinatesPending' }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${init?.method || 'GET'} ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('crypto', { randomUUID: () => 'merchant-create-key-001' })
    const user = userEvent.setup()
    render(<App />)

    await user.type(screen.getByLabelText('کلید API'), 'customer-key-for-test')
    await user.click(screen.getByRole('button', { name: 'اتصال به پنل' }))
    expect(await screen.findByRole('heading', { name: 'داشبورد کسب‌وکار' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'ارسال جدید' }))
    expect(screen.getByRole('navigation', { name: 'مراحل ثبت ارسال' })).toHaveTextContent('امکان‌سنجی و قیمت')
    expect(screen.getByText('هنوز محاسبه نشده')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ذخیره پیش‌نویس' })).toBeDisabled()
    await user.type(screen.getByLabelText('شناسه سفارش داخلی'), 'ORDER-8421')
    await user.selectOptions(screen.getByLabelText('شعبهٔ مبدا'), branchId)
    await user.type(screen.getByLabelText('آدرس مبدا'), 'تهران، خیابان ونک')
    await user.type(screen.getByLabelText('آدرس مقصد'), 'تهران، یوسف‌آباد')
    await user.type(screen.getByLabelText('عرض جغرافیایی مقصد'), '35.70')
    await user.click(screen.getByRole('button', { name: 'ثبت درخواست برای بررسی' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('طول و عرض جغرافیایی را هر دو وارد کنید')
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/v1/delivery-requests' && init?.method === 'POST')).toBe(false)
    await user.type(screen.getByLabelText('طول جغرافیایی مقصد'), '51.40')
    await user.clear(screen.getByLabelText('تعداد کیسه'))
    await user.type(screen.getByLabelText('تعداد کیسه'), '2')
    await user.type(screen.getByLabelText('وزن تقریبی (کیلوگرم)'), '2.5')
    await user.click(screen.getByRole('button', { name: 'ثبت درخواست برای بررسی' }))

    expect(await screen.findByRole('status')).toHaveTextContent(requestId)
    expect(screen.getByRole('status')).toHaveTextContent('مختصات هنوز ثبت نشده')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/v1/delivery-requests', expect.objectContaining({ method: 'POST' })))
    const [, options] = fetchMock.mock.calls.find(([url, init]) => String(url) === '/v1/delivery-requests' && init?.method === 'POST')!
    expect(options?.headers).toMatchObject({
      Authorization: 'Bearer customer-key-for-test',
      'Idempotency-Key': 'merchant-create-key-001',
    })
    expect(JSON.parse(String(options?.body))).toMatchObject({
      external_reference: 'ORDER-8421',
      branch_id: branchId,
      pickup: { address_text: 'تهران، خیابان ونک', latitude: 35.75, longitude: 51.41 },
      dropoff: { address_text: 'تهران، یوسف‌آباد', latitude: 35.7, longitude: 51.4 },
      shipment: { shipment_model: 'BAG_BASED', bag_count: 2, estimated_weight_kg: 2.5, load_class: 'M' },
      requested_service: 'URBAN_DELIVERY',
      requested_priority: 'STANDARD',
    })
    expect(localStorage.length).toBe(0)
  })
})
