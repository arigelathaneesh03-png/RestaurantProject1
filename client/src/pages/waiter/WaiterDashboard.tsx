import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  XCircle,
  Clock,
  Receipt,
  Utensils,
  LogOut,
  Wifi,
  WifiOff,
  KeyRound,
  AlertCircle,
  Banknote,
  Zap,
  Home,
  ClipboardList,
  LayoutGrid,
  CreditCard,
  UtensilsCrossed,
  ChevronRight,
  ArrowRight,
} from 'lucide-react';
import {
  apiFetch,
  createSocketConnection,
  formatMoney,
  formatTimeAgo,
  newIdempotencyKey,
} from '../../api/client';
import { useAuth } from '../../context/AuthContext';

interface WaiterDashboardData {
  stats: {
    activeTables: number;
    pendingRequests: number;
    ordersServedToday: number;
    foodReadyCount: number;
  };
  tables: Array<{
    id: number;
    table_number: string;
    capacity: number;
    status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED';
    active_session_id: number | null;
    active_session_status: string | null;
  }>;
  pendingVerifications: Array<{
    session_id: number;
    table_id: number;
    table_number: string;
    guest_name: string;
    status: string;
    created_at: string;
    active_otp: string | null;
    otp_expires_at: string | null;
  }>;
  recentOrders: Array<{
    id: number;
    session_id: number;
    table_number: string;
    status: string;
    priority: string;
    total_cents: number;
    created_at: string;
    orderNotes?: string[];
    items: Array<{ id: number; item_name_snapshot: string; quantity: number; instruction?: string | null }>;
  }>;
  readyOrders: Array<{
    id: number;
    table_number: string;
    created_at: string;
    items: Array<{ id: number; item_name_snapshot: string; quantity: number }>;
  }>;
  bills: Array<{
    id: number;
    session_id: number;
    table_number: string;
    guest_name?: string;
    subtotal_cents: number;
    discount_cents: number;
    tax_cents: number;
    tip_cents: number;
    total_cents: number;
    status: 'OPEN' | 'PENDING_PAYMENT' | 'PAID';
    latest_payment_method: string | null;
    latest_payment_status: string | null;
    items?: Array<{
      id: number;
      order_id: number;
      item_name_snapshot: string;
      quantity: number;
      line_total_cents: number;
    }>;
  }>;
  reservations?: Array<{
    id: number;
    table_id: number;
    table_number: string;
    guest_name: string;
    guest_phone: string;
    party_size: number;
    reserved_for: string;
    status: 'CONFIRMED' | 'SEATED' | 'CANCELLED' | 'COMPLETED';
  }>;
  notifications: Array<{
    id: number;
    type: string;
    title: string;
    message: string;
    is_read: number;
    created_at: string;
  }>;
}

export function WaiterDashboard() {
  const { user, token, logout } = useAuth();
  const [data, setData] = useState<WaiterDashboardData | null>(null);
  const [activeSection, setActiveSection] = useState<'overview' | 'verify' | 'tables' | 'orders' | 'billing'>('overview');
  const [socketConnected, setSocketConnected] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  const [trackedOrder, setTrackedOrder] = useState<WaiterDashboardData['recentOrders'][number] | null>(null);
  const [resForm, setResForm] = useState({ tableId: 1, guestName: '', guestPhone: '', partySize: '2' });

  const loadDashboard = useCallback(async () => {
    try {
      const res = await apiFetch<WaiterDashboardData>('/api/waiter/dashboard', { staffToken: token });
      setData(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load waiter dashboard');
    }
  }, [token]);

  const handleUpdateReservation = async (
    reservationId: number,
    status: 'SEATED' | 'CANCELLED' | 'COMPLETED'
  ) => {
    setErrorMsg('');
    try {
      await apiFetch(`/api/waiter/reservations/${reservationId}`, {
        method: 'PATCH',
        staffToken: token,
        body: JSON.stringify({ status }),
      });
      setToastMsg(`Reservation #${reservationId} updated to ${status}.`);
      await loadDashboard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Reservation update failed');
    }
  };

  const handleCreateReservation = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/waiter/reservations', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({
          tableId: Number(resForm.tableId),
          guestName: resForm.guestName,
          guestPhone: resForm.guestPhone,
          partySize: Number(resForm.partySize || 2),
          reservedFor: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        }),
      });
      setResForm({ ...resForm, guestName: '', guestPhone: '' });
      setToastMsg('Reservation confirmed.');
      await loadDashboard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not create reservation');
    }
  };

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  useEffect(() => {
    const socket = createSocketConnection({ staffToken: token });
    socket.on('connect', () => {
      setSocketConnected(true);
      void loadDashboard();
    });
    socket.on('disconnect', () => setSocketConnected(false));

    const refreshWithToast = (msg?: string) => {
      if (msg) setToastMsg(msg);
      void loadDashboard();
    };

    socket.on('session:verification_requested', (p: { title?: string }) =>
      refreshWithToast(p?.title || 'New customer verification request')
    );
    socket.on('waiter:queue_updated', () => refreshWithToast());
    socket.on('order:created', (p: { title?: string }) => refreshWithToast(p?.title || 'New order received!'));
    socket.on('order:updated', () => refreshWithToast());
    socket.on('order:ready', (p: { title?: string }) =>
      refreshWithToast(p?.title || 'Food Ready for pickup!')
    );
    socket.on('table:updated', () => refreshWithToast());
    socket.on('bill:requested', (p: { title?: string }) => refreshWithToast(p?.title || 'Bill requested'));
    socket.on('payment:verified', () => refreshWithToast('Payment verified'));

    return () => {
      socket.disconnect();
    };
  }, [token, loadDashboard]);

  const handleVerifySession = async (sessionId: number, action: 'ACCEPT' | 'REJECT') => {
    setErrorMsg('');
    setBusyId(`verify-${sessionId}`);
    try {
      const res = await apiFetch<{ otp?: string; tableNumber?: string; status: string }>(
        `/api/waiter/sessions/${sessionId}/verify`,
        {
          method: 'POST',
          staffToken: token,
          body: JSON.stringify({ action }),
        }
      );
      if (action === 'ACCEPT' && res.otp) {
        setToastMsg(`Table ${res.tableNumber} OTP generated: ${res.otp}`);
      } else {
        setToastMsg('Verification request declined.');
      }
      await loadDashboard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleServeOrder = async (orderId: number) => {
    setErrorMsg('');
    setBusyId(`serve-${orderId}`);
    try {
      await apiFetch(`/api/waiter/orders/${orderId}/serve`, {
        method: 'POST',
        staffToken: token,
      });
      setToastMsg(`Order #${orderId} marked as Served.`);
      await loadDashboard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not mark order served');
    } finally {
      setBusyId(null);
    }
  };

  const handleTableStatus = async (tableId: number, status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED') => {
    setErrorMsg('');
    try {
      await apiFetch(`/api/waiter/tables/${tableId}/status`, {
        method: 'PATCH',
        staffToken: token,
        body: JSON.stringify({ status }),
      });
      await loadDashboard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Table update failed');
    }
  };

  const handleRecordCashPayment = async (billId: number, totalCents: number) => {
    setErrorMsg('');
    setBusyId(`pay-${billId}`);
    try {
      await apiFetch('/api/payments/cash', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({
          billId,
          receivedAmountCents: totalCents,
          idempotencyKey: newIdempotencyKey(`cash-${billId}`),
        }),
      });
      setToastMsg(`Cash payment verified for Bill #${billId}. Table is now Available.`);
      await loadDashboard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Cash payment failed');
    } finally {
      setBusyId(null);
    }
  };

  const currency = user?.currency ?? 'INR';
  const firstName = (user?.fullName ?? 'Waiter').split(' ')[0];
  const latestIncomingOrder = data?.recentOrders.find((o) =>
    ['PLACED', 'ACCEPTED', 'PREPARING'].includes(o.status)
  );

  return (
    <div className="min-h-screen bg-[#FAF7F2] text-stone-900 max-w-md mx-auto border-x border-stone-200/80 pb-24">
      {/* Reference 1 Top Bar */}
      <header className="px-4 pt-4 pb-2 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-10 h-10 rounded-xl bg-emerald-100 border border-emerald-200 flex items-center justify-center text-emerald-800">
            <UtensilsCrossed className="w-5 h-5" />
          </div>
          <div>
            <div className="font-extrabold text-sm leading-tight text-stone-900">
              {user?.restaurantName ?? 'Saffron & Ember'}
            </div>
            <div className="text-[11px] text-stone-500 flex items-center gap-1.5">
              <span>Restaurant</span>
              <span>•</span>
              {socketConnected ? (
                <span className="inline-flex items-center gap-0.5 text-emerald-700 font-medium">
                  <Wifi className="w-2.5 h-2.5" /> Live
                </span>
              ) : (
                <span className="inline-flex items-center gap-0.5 text-amber-600">
                  <WifiOff className="w-2.5 h-2.5" /> Syncing
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-9 h-9 rounded-full bg-stone-200 border border-stone-300 flex items-center justify-center font-bold text-xs text-stone-800">
            {firstName.slice(0, 2).toUpperCase()}
            <span className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-[#FAF7F2]" />
          </div>
          <button
            type="button"
            onClick={() => void logout()}
            className="p-2 rounded-xl bg-white border border-stone-200 text-stone-600 hover:bg-stone-100 cursor-pointer"
            title="Logout"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      <div className="px-4 space-y-4">
        {/* Greeting */}
        <div className="pt-1">
          <h1 className="text-xl font-extrabold tracking-tight text-stone-900">Hello, {firstName}!</h1>
          <p className="text-xs text-stone-500">Let&apos;s make your service smooth today</p>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
        {toastMsg && (
          <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center justify-between gap-2 font-semibold">
            <span>{toastMsg}</span>
            <button type="button" onClick={() => setToastMsg('')} className="cursor-pointer font-bold">
              ×
            </button>
          </div>
        )}

        {!data ? (
          <div className="p-8 text-center text-sm text-stone-500">Loading floor dashboard...</div>
        ) : (
          <>
            {/* 3 Quick Stats Row (Reference 1) */}
            {activeSection === 'overview' && (
              <>
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="bg-white rounded-2xl p-3 border border-stone-200/70 shadow-2xs">
                    <div className="flex items-center gap-2">
                      <span className="w-8 h-8 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center">
                        <LayoutGrid className="w-4 h-4" />
                      </span>
                      <span className="text-xl font-black text-stone-900">{data.stats.activeTables}</span>
                    </div>
                    <div className="text-[11px] text-stone-500 mt-2 font-medium">Active Tables</div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setActiveSection('verify')}
                    className="bg-white rounded-2xl p-3 border border-stone-200/70 shadow-2xs text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <span className="w-8 h-8 rounded-full bg-amber-100 text-amber-600 flex items-center justify-center">
                        <Bell className="w-4 h-4" />
                      </span>
                      <span className="text-xl font-black text-stone-900">{data.stats.pendingRequests}</span>
                    </div>
                    <div className="text-[11px] text-stone-500 mt-2 font-medium">Pending Requests</div>
                  </button>

                  <div className="bg-white rounded-2xl p-3 border border-stone-200/70 shadow-2xs">
                    <div className="flex items-center gap-2">
                      <span className="w-8 h-8 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center">
                        <CheckCircle2 className="w-4 h-4" />
                      </span>
                      <span className="text-xl font-black text-stone-900">{data.stats.ordersServedToday}</span>
                    </div>
                    <div className="text-[11px] text-stone-500 mt-2 font-medium">Served Today</div>
                  </div>
                </div>

                {/* New Order Received Coral Banner (Reference 1) */}
                {latestIncomingOrder && (
                  <div className="rounded-2xl bg-[#FCEAE4] border border-[#F8D0C2] p-3.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <span className="w-9 h-9 rounded-full bg-white text-[#D94E34] flex items-center justify-center shrink-0">
                        <Zap className="w-4 h-4" />
                      </span>
                      <div>
                        <div className="font-bold text-xs text-stone-900">New Order Received!</div>
                        <div className="text-[11px] text-stone-600">
                          Table {latestIncomingOrder.table_number} •{' '}
                          {latestIncomingOrder.items.reduce((s, i) => s + i.quantity, 0)} Items
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveSection('orders')}
                      className="px-3.5 py-2 rounded-xl bg-[#D94E34] hover:bg-[#c54128] text-white text-xs font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      View Order <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </>
            )}

            {/* FOOD READY ALERTS (Waiter Pickup & Serve) */}
            {(activeSection === 'overview' || activeSection === 'orders') &&
              data.readyOrders.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h2 className="font-bold text-sm text-emerald-900">Food Ready to Serve</h2>
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                      {data.readyOrders.length} Ready
                    </span>
                  </div>
                  {data.readyOrders.map((order) => (
                    <div
                      key={order.id}
                      className="rounded-2xl bg-emerald-50 border border-emerald-300 p-3.5 flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="w-10 h-10 rounded-full bg-emerald-200 text-emerald-900 font-black text-xs flex items-center justify-center shrink-0">
                          {order.table_number}
                        </span>
                        <div className="min-w-0">
                          <div className="font-bold text-xs text-stone-900 truncate">
                            {order.items.map((i) => `${i.quantity}× ${i.item_name_snapshot}`).join(', ')}
                          </div>
                          <div className="text-[11px] text-emerald-800 flex items-center gap-1 mt-0.5">
                            <Clock className="w-3 h-3" /> {formatTimeAgo(order.created_at)} • Ready
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busyId === `serve-${order.id}`}
                        onClick={() => void handleServeOrder(order.id)}
                        className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-40"
                      >
                        Serve <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </section>
              )}

            {/* CUSTOMER VERIFICATION & OTP */}
            {(activeSection === 'overview' || activeSection === 'verify') &&
              (data.pendingVerifications.length > 0 || activeSection === 'verify') && (
                <section className="space-y-2.5">
                  <h2 className="font-bold text-sm text-stone-900">Customer Verification Requests</h2>
                  {data.pendingVerifications.length === 0 ? (
                    <div className="bg-white rounded-2xl border border-stone-200 p-4 text-xs text-stone-500">
                      No pending customer verification requests.
                    </div>
                  ) : (
                    data.pendingVerifications.map((reqItem) => (
                      <div
                        key={reqItem.session_id}
                        className="bg-white rounded-2xl border border-amber-300 p-4 space-y-3 shadow-2xs"
                      >
                        <div className="flex items-center justify-between">
                          <div>
                            <span className="px-2.5 py-1 rounded-lg bg-amber-100 text-amber-900 font-bold text-xs">
                              Table {reqItem.table_number}
                            </span>
                            <span className="ml-2 text-xs text-stone-500">
                              {formatTimeAgo(reqItem.created_at)}
                            </span>
                          </div>
                          <span className="text-[11px] font-bold text-amber-700">{reqItem.status}</span>
                        </div>

                        {reqItem.active_otp && (
                          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 flex items-center justify-between">
                            <div>
                              <div className="text-[11px] text-emerald-800 font-semibold">
                                Share OTP with guest at Table {reqItem.table_number}:
                              </div>
                              <div className="text-2xl font-black tracking-[0.25em] text-emerald-950">
                                {reqItem.active_otp}
                              </div>
                            </div>
                            <KeyRound className="w-6 h-6 text-emerald-600" />
                          </div>
                        )}

                        <div className="grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            disabled={busyId === `verify-${reqItem.session_id}`}
                            onClick={() => void handleVerifySession(reqItem.session_id, 'ACCEPT')}
                            className="py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            {reqItem.active_otp ? 'New OTP' : 'Verify & Issue OTP'}
                          </button>
                          <button
                            type="button"
                            disabled={busyId === `verify-${reqItem.session_id}`}
                            onClick={() => void handleVerifySession(reqItem.session_id, 'REJECT')}
                            className="py-2.5 rounded-xl bg-rose-50 border border-rose-200 hover:bg-rose-100 text-rose-700 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                          >
                            <XCircle className="w-4 h-4" />
                            Reject
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </section>
              )}

            {/* TABLE STATUS PASTEL TILES (Reference 1) */}
            {(activeSection === 'overview' || activeSection === 'tables') && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="font-bold text-sm text-stone-900">Table Status</h2>
                  {activeSection === 'overview' && (
                    <button
                      type="button"
                      onClick={() => setActiveSection('tables')}
                      className="text-xs font-semibold text-emerald-700 flex items-center gap-0.5 cursor-pointer"
                    >
                      View All <ArrowRight className="w-3 h-3" />
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-4 gap-2">
                  {(activeSection === 'overview' ? data.tables.slice(0, 4) : data.tables).map((t) => {
                    const pastel =
                      t.status === 'AVAILABLE'
                        ? 'bg-[#E7F5EA] text-emerald-800 border-emerald-200/70'
                        : t.status === 'OCCUPIED'
                        ? 'bg-[#FDF0DF] text-amber-800 border-amber-200/70'
                        : 'bg-[#EEEBFA] text-indigo-800 border-indigo-200/70';

                    return (
                      <div key={t.id} className={`rounded-2xl border p-2.5 text-center space-y-1.5 ${pastel}`}>
                        <LayoutGrid className="w-4 h-4 mx-auto opacity-80" />
                        <div className="font-black text-sm text-stone-900">{t.table_number}</div>
                        <div className="text-[10px] font-bold capitalize">{t.status.toLowerCase()}</div>
                        {activeSection === 'tables' && (
                          <select
                            value={t.status}
                            onChange={(e) =>
                              void handleTableStatus(
                                t.id,
                                e.target.value as 'AVAILABLE' | 'OCCUPIED' | 'RESERVED'
                              )
                            }
                            className="w-full mt-1 rounded-lg bg-white/90 border border-stone-300 px-1 py-1 text-[10px] font-semibold text-stone-800"
                          >
                            <option value="AVAILABLE">Avail</option>
                            <option value="OCCUPIED">Occup</option>
                            <option value="RESERVED">Resv</option>
                          </select>
                        )}
                      </div>
                    );
                  })}
                </div>

                {activeSection === 'tables' && (
                  <div className="pt-3 space-y-3">
                    <h3 className="font-bold text-sm text-stone-900">Reservations</h3>
                    <form
                      onSubmit={handleCreateReservation}
                      className="bg-white rounded-2xl border border-stone-200 p-3 space-y-2"
                    >
                      <div className="grid grid-cols-3 gap-2">
                        <select
                          value={resForm.tableId}
                          onChange={(e) => setResForm({ ...resForm, tableId: Number(e.target.value) })}
                          className="rounded-xl border border-stone-300 px-2 py-1.5 text-xs font-semibold"
                        >
                          {data.tables.map((t) => (
                            <option key={t.id} value={t.id}>
                              Table {t.table_number}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          required
                          placeholder="Guest name"
                          value={resForm.guestName}
                          onChange={(e) => setResForm({ ...resForm, guestName: e.target.value })}
                          className="col-span-2 rounded-xl border border-stone-300 px-2.5 py-1.5 text-xs"
                        />
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          required
                          placeholder="Phone"
                          value={resForm.guestPhone}
                          onChange={(e) => setResForm({ ...resForm, guestPhone: e.target.value })}
                          className="flex-1 rounded-xl border border-stone-300 px-2.5 py-1.5 text-xs"
                        />
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={resForm.partySize}
                          onChange={(e) => setResForm({ ...resForm, partySize: e.target.value })}
                          className="w-16 rounded-xl border border-stone-300 px-2 py-1.5 text-xs"
                        />
                        <button
                          type="submit"
                          className="px-3.5 py-1.5 rounded-xl bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                        >
                          Reserve
                        </button>
                      </div>
                    </form>

                    {(data.reservations ?? []).map((r) => (
                      <div
                        key={r.id}
                        className="bg-white rounded-2xl border border-stone-200 p-3 flex items-center justify-between gap-2 text-xs"
                      >
                        <div>
                          <div className="font-bold text-stone-900">
                            {r.guest_name} • Table {r.table_number} ({r.party_size} guests)
                          </div>
                          <div className="text-[11px] text-stone-500">
                            {r.guest_phone} • Status: <strong>{r.status}</strong>
                          </div>
                        </div>
                        {r.status === 'CONFIRMED' && (
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleUpdateReservation(r.id, 'SEATED')}
                              className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white font-bold cursor-pointer"
                            >
                              Seat
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleUpdateReservation(r.id, 'CANCELLED')}
                              className="px-2 py-1 rounded-lg bg-stone-100 text-stone-600 font-semibold cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* RECENT ORDERS (Reference 1) */}
            {(activeSection === 'overview' || activeSection === 'orders') && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="font-bold text-sm text-stone-900">Recent Orders</h2>
                  {activeSection === 'overview' && (
                    <button
                      type="button"
                      onClick={() => setActiveSection('orders')}
                      className="text-xs font-semibold text-emerald-700 flex items-center gap-0.5 cursor-pointer"
                    >
                      View All <ArrowRight className="w-3 h-3" />
                    </button>
                  )}
                </div>

                {data.recentOrders.length === 0 ? (
                  <div className="bg-white rounded-2xl border border-stone-200 p-4 text-xs text-stone-500">
                    No orders placed today yet.
                  </div>
                ) : (
                  (activeSection === 'overview' ? data.recentOrders.slice(0, 4) : data.recentOrders).map((ord) => (
                    <div
                      key={ord.id}
                      className="bg-white rounded-2xl border border-stone-200/80 p-3 flex items-center justify-between gap-2.5 shadow-2xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-9 h-9 rounded-full bg-[#E7F5EA] text-emerald-900 font-black text-xs flex items-center justify-center shrink-0">
                          {ord.table_number}
                        </span>
                        <div className="min-w-0">
                          <div className="font-bold text-xs text-stone-900 truncate">
                            {ord.items.map((i) => `${i.item_name_snapshot} ×${i.quantity}`).join(', ')}
                          </div>
                          <div className="text-[11px] text-stone-500 flex items-center gap-1.5 mt-0.5">
                            <Clock className="w-3 h-3" />
                            <span>{formatTimeAgo(ord.created_at)}</span>
                            <span
                              className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                                ord.status === 'READY'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : ord.status === 'SERVED'
                                  ? 'bg-stone-100 text-stone-600'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {ord.status}
                            </span>
                          </div>
                          {ord.items.some((i) => i.instruction) && (
                            <div className="text-[10px] text-amber-800 truncate mt-0.5 font-medium">
                              Notes:{' '}
                              {ord.items
                                .filter((i) => i.instruction)
                                .map((i) => `${i.item_name_snapshot}: ${i.instruction}`)
                                .join(' • ')}
                            </div>
                          )}
                        </div>
                      </div>

                      {ord.status === 'READY' ? (
                        <button
                          type="button"
                          disabled={busyId === `serve-${ord.id}`}
                          onClick={() => void handleServeOrder(ord.id)}
                          className="px-3 py-1.5 rounded-full bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                        >
                          Serve <ArrowRight className="w-3 h-3" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setTrackedOrder(ord)}
                          className="px-3 py-1.5 rounded-full border border-stone-200 text-stone-700 text-xs font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
                        >
                          Track <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  ))
                )}
              </section>
            )}

            {/* QUICK ACTIONS 4-TILE ROW (Reference 1) */}
            {activeSection === 'overview' && (
              <section className="grid grid-cols-4 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setActiveSection('verify')}
                  className="bg-[#EEF7F0] rounded-2xl p-2.5 text-center space-y-1.5 cursor-pointer hover:brightness-95"
                >
                  <KeyRound className="w-5 h-5 mx-auto text-emerald-700" />
                  <div className="text-[11px] font-bold text-stone-800 leading-tight">Verify Customer</div>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSection('orders')}
                  className="bg-[#EEF4FC] rounded-2xl p-2.5 text-center space-y-1.5 cursor-pointer hover:brightness-95"
                >
                  <Utensils className="w-5 h-5 mx-auto text-blue-700" />
                  <div className="text-[11px] font-bold text-stone-800 leading-tight">Check Orders</div>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSection('orders')}
                  className="bg-[#F2EFFB] rounded-2xl p-2.5 text-center space-y-1.5 cursor-pointer hover:brightness-95"
                >
                  <Bell className="w-5 h-5 mx-auto text-indigo-700" />
                  <div className="text-[11px] font-bold text-stone-800 leading-tight">Food Ready</div>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSection('billing')}
                  className="bg-[#FDF3EB] rounded-2xl p-2.5 text-center space-y-1.5 cursor-pointer hover:brightness-95"
                >
                  <CreditCard className="w-5 h-5 mx-auto text-amber-700" />
                  <div className="text-[11px] font-bold text-stone-800 leading-tight">View Bill</div>
                </button>
              </section>
            )}

            {/* BILLING & CASH SETTLEMENT */}
            {activeSection === 'billing' && (
              <section className="space-y-2.5">
                <h2 className="font-bold text-sm text-stone-900">Table Bills &amp; Payment Status</h2>
                {data.bills.length === 0 ? (
                  <div className="bg-white rounded-2xl border border-stone-200 p-4 text-xs text-stone-500">
                    No active or today&apos;s bills yet.
                  </div>
                ) : (
                  data.bills.map((bill) => (
                    <div key={bill.id} className="bg-white rounded-2xl border border-stone-200 p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <span className="font-bold text-sm">
                            Table {bill.table_number} • Bill #{bill.id}
                          </span>
                          {bill.guest_name && (
                            <span className="ml-2 text-[11px] text-stone-400">{bill.guest_name}</span>
                          )}
                          <div className="text-[11px] text-stone-500">
                            Total:{' '}
                            <strong className="text-stone-900">{formatMoney(bill.total_cents, currency)}</strong>
                            {bill.tip_cents > 0 && ` (incl. ${formatMoney(bill.tip_cents, currency)} tip)`}
                          </div>
                        </div>
                        <span
                          className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${
                            bill.status === 'PAID'
                              ? 'bg-emerald-100 text-emerald-800'
                              : bill.status === 'PENDING_PAYMENT'
                              ? 'bg-amber-100 text-amber-900'
                              : 'bg-stone-100 text-stone-700'
                          }`}
                        >
                          {bill.status}
                        </span>
                      </div>

                      {bill.items && bill.items.length > 0 && (
                        <div className="rounded-xl bg-stone-50 border border-stone-100 p-2.5 space-y-1 text-xs">
                          {bill.items.map((it) => (
                            <div key={it.id} className="flex justify-between text-stone-700">
                              <span>
                                {it.quantity}× {it.item_name_snapshot}
                              </span>
                              <span className="font-semibold">{formatMoney(it.line_total_cents, currency)}</span>
                            </div>
                          ))}
                          <div className="pt-1 border-t border-stone-200 flex justify-between text-[11px] text-stone-500">
                            <span>Subtotal + Tax {bill.discount_cents > 0 ? '- Offer' : ''}</span>
                            <span>{formatMoney(bill.total_cents - bill.tip_cents, currency)}</span>
                          </div>
                        </div>
                      )}

                      {bill.status !== 'PAID' && bill.total_cents > 0 && (
                        <button
                          type="button"
                          disabled={busyId === `pay-${bill.id}`}
                          onClick={() => void handleRecordCashPayment(bill.id, bill.total_cents)}
                          className="w-full py-3 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                        >
                          <Banknote className="w-4 h-4" />
                          Record Verified Cash Payment ({formatMoney(bill.total_cents, currency)})
                        </button>
                      )}
                    </div>
                  ))
                )}
              </section>
            )}
          </>
        )}
      </div>

      {/* Track Order Detail Modal */}
      {trackedOrder && (
        <div className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4">
          <div className="w-full max-w-sm bg-white rounded-2xl p-5 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="font-extrabold text-base">
                Order #{trackedOrder.id} • Table {trackedOrder.table_number}
              </h3>
              <button
                type="button"
                onClick={() => setTrackedOrder(null)}
                className="text-sm font-bold text-stone-400 cursor-pointer"
              >
                ×
              </button>
            </div>
            <div className="text-xs text-stone-500">
              Status: <strong className="text-stone-900">{trackedOrder.status}</strong> •{' '}
              {formatTimeAgo(trackedOrder.created_at)}
            </div>
            <div className="divide-y divide-stone-100 text-xs">
              {trackedOrder.items.map((it) => (
                <div key={it.id} className="py-1.5">
                  <div className="font-semibold">
                    {it.quantity}× {it.item_name_snapshot}
                  </div>
                  {it.instruction && <div className="text-amber-700">Note: {it.instruction}</div>}
                </div>
              ))}
            </div>
            {trackedOrder.orderNotes && trackedOrder.orderNotes.length > 0 && (
              <div className="p-2 rounded-xl bg-amber-50 text-xs text-amber-900">
                Order Note: {trackedOrder.orderNotes.join(' • ')}
              </div>
            )}
            <button
              type="button"
              onClick={() => setTrackedOrder(null)}
              className="w-full py-2.5 rounded-xl bg-stone-900 text-white text-xs font-bold cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {/* Reference 1 Fixed Bottom Navigation */}
      <nav className="fixed bottom-0 inset-x-0 max-w-md mx-auto bg-white border-t border-stone-200 grid grid-cols-4 py-2 px-2 z-40">
        {[
          { id: 'overview', label: 'Dashboard', icon: Home },
          { id: 'orders', label: 'Orders', icon: ClipboardList },
          { id: 'tables', label: 'Tables', icon: LayoutGrid },
          { id: 'billing', label: 'Bills', icon: Receipt },
        ].map((nav) => {
          const Icon = nav.icon;
          const active = activeSection === nav.id;
          return (
            <button
              key={nav.id}
              type="button"
              onClick={() => setActiveSection(nav.id as typeof activeSection)}
              className={`flex flex-col items-center gap-0.5 py-1 text-[11px] font-semibold cursor-pointer ${
                active ? 'text-emerald-700' : 'text-stone-400 hover:text-stone-600'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span>{nav.label}</span>
              {active && <span className="w-6 h-0.5 rounded-full bg-emerald-700 mt-0.5" />}
            </button>
          );
        })}
      </nav>
    </div>
  );
}
