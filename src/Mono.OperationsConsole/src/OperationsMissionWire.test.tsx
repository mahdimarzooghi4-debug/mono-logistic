import { cleanup, render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const firstMission = 'mis_' + '1'.repeat(32)
const secondMission = 'mis_' + '2'.repeat(32)
const customer = 'cus_' + '3'.repeat(32)
const delivery = 'drq_' + '4'.repeat(32)
const courier = 'crr_' + '5'.repeat(32)
const offer = 'mco_' + '6'.repeat(32)
const event = 'evt_' + '7'.repeat(32)
const timestamp = '2026-10-23T12:00:00Z'

const first = {
  mission_id: firstMission, customer_id: customer, delivery_request_id: delivery,
  committed_delivery_at: timestamp, created_at: timestamp, attempt_count: 1,
  delivery_overdue: false, delivery_window_state: 'upcoming',
  active_offer: { offer_id: offer, courier_id: courier, zone_id: 'zone-fixture', status: 'OFFERED',
    created_at: timestamp, expires_at: timestamp, deadline_passed: false },
  latest_attempt: { offer_id: offer, courier_id: courier, status: 'OFFERED',
    last_action: 'OFFERED', last_reason: null, last_occurred_at: timestamp },
}
const second = { ...first, mission_id: secondMission, attempt_count: 0, active_offer: null, latest_attempt: null }

describe('operations console uses the standalone Mono mission wire contract', () => {
  it.each([false, true])('binds queue, pagination and history to real API fields (mismatched timeline: %s)', async (mismatch) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://mono-fixture.invalid')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-admin-token')
      if (url.pathname === '/operations/v1/dispatch/queue') {
        return Response.json(url.searchParams.get('cursor') === firstMission ? { items: [second], next_cursor: null }
          : { items: [first], next_cursor: firstMission })
      }
      if (url.pathname === '/operations/v1/dashboard/summary') return Response.json({
        as_of: timestamp, business_date: '2026-10-23', sla_horizon_minutes: 15,
        active_mission_count: 2, online_courier_count: 1, delivered_today_count: 0,
        unassigned_mission_count: 2, sla_at_risk_count: 0, sla_overdue_count: 0,
        on_time_delivered_today_count: 0, on_time_delivery_rate_percent: 0,
      })
      if (url.pathname === `/operations/v1/missions/${firstMission}`) return Response.json({
        mission_id: firstMission, customer_id: customer, delivery_request_id: delivery,
        committed_delivery_at: timestamp, created_at: timestamp, status: 'SEARCHING_COURIER',
      })
      if (url.pathname === `/operations/v1/missions/${firstMission}/timeline`) return Response.json({
        mission_id: mismatch ? secondMission : firstMission,
        events: [{ event_id: event, event_type: 'mission.searching_courier', sequence: 1, occurred_at: timestamp }],
      })
      throw new Error(`Unexpected fixture path: ${url.pathname}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getAllByRole('button', { name: 'اتصال API' })[0])
    await user.type(screen.getByLabelText('توکن Bearer'), 'fixture-admin-token')
    await user.click(screen.getByRole('button', { name: 'اتصال و دریافت داده' }))
    await user.click(screen.getByRole('button', { name: 'مأموریت‌ها' }))
    const details = await screen.findByRole('button', { name: `جزئیات مأموریت ${firstMission}` })
    expect(screen.getByText('پیشنهاد ارسال شده؛ تخصیص ندارد')).toBeInTheDocument()
    expect(screen.getByText(courier)).toBeInTheDocument()
    expect(screen.getByText('zone-fixture')).toBeInTheDocument()
    await user.click(details)
    const drawer = await screen.findByRole('dialog', { name: 'جزئیات مأموریت' })
    if (mismatch) {
      expect(await within(drawer).findByText('سابقه به همین مأموریت تعلق ندارد.')).toBeInTheDocument()
      expect(within(drawer).queryByText('جست‌وجوی پیک آغاز شد')).not.toBeInTheDocument()
    } else {
      expect(await within(drawer).findByText('جست‌وجوی پیک آغاز شد')).toBeInTheDocument()
    }
    await user.click(within(drawer).getByRole('button', { name: 'بستن' }))
    await user.click(screen.getByRole('button', { name: 'بعدی' }))
    expect(await screen.findByRole('button', { name: `جزئیات مأموریت ${secondMission}` })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'بعدی' })).toBeDisabled())
    expect(fetchMock.mock.calls.some(([input]) => new URL(String(input), 'https://mono-fixture.invalid').searchParams.get('cursor') === firstMission)).toBe(true)
  })
})
