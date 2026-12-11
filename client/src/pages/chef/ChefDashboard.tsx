import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChefHat,
  Bell,
  Clock,
  Flame,
  Check,
  LogOut,
  Wifi,
  WifiOff,
  AlertTriangle,
  UtensilsCrossed,
  RefreshCw,
  ClipboardList,
  CheckCircle2,
} from 'lucide-react';
import { apiFetch, createSocketConnection, formatTimeAgo } from '../../api/client';
import { useAuth } from '../../context/AuthContext';

interface ChefOrder {
  id: number;
  session_id: number;
  table_id: number;
  table_number: string;
  status: 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'READY' | 'SERVED';
  priority: 'NORMAL' | 'HIGH' | 'RUSH';
  created_at: string;
  updated_at: string;
  assigned_chef_name: string | null;
  orderNotes: string[];
  items: Array<{
    id: number;
    food_item_id: number;
    item_name_snapshot: string;
    quantity: number;
    category_id: number;
    category_name: string;
    diet_type: 'VEG' | 'NON_VEG';
    prep_time_mins: number;
    instruction: string | null;
  }>;
}

interface ChefNotification {
  id: number;
  title: string;
  message: string;
  is_read: number;
  created_at: string;
}

export function ChefDashboard() {
  const { user, token, logout } = useAuth();

  const [orders, setOrders] = useState<ChefOrder[]>([]);
  const [categories, setCategories] = useState<Array<{ id: number; name: string }>>([]);
  const [notifications, setNotifications] = useState<ChefNotification[]>([]);
  const [statusTab, setStatusTab] = useState<'ACTIVE' | 'PLACED' | 'PREPARING' | 'COMPLETED'>('ACTIVE');
  const [categoryFilter, setCategoryFilter] = useState<number | 'ALL'>('ALL');
  const [priorityFilter, setPriorityFilter] = useState<'ALL' | 'RUSH' | 'HIGH' | 'NORMAL'>('ALL');
  const [socketConnected, setSocketConnected] = useState(false);
  const [busyOrderId, setBusyOrderId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [showAlerts, setShowAlerts] = useState(false);

  const loadOrders = useCallback(async () => {
    try {
      const data = await apiFetch<{
        orders: ChefOrder[];
        categories: Array<{ id: number; name: string }>;
        notifications: ChefNotification[];
      }>('/api/chef/orders?status=ALL', { staffToken: token });
      setOrders(data.orders);
      setCategories(data.categories);
      setNotifications(data.notifications);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load kitchen orders');
    }
  }, [token]);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  useEffect(() => {
    const socket = createSocketConnection({ staffToken: token });
    socket.on('connect', () => {
      setSocketConnected(true);
      void loadOrders();
    });
    socket.on('disconnect', () => setSocketConnected(false));
    socket.on('order:created', () => void loadOrders());
    socket.on('order:updated', () => void loadOrders());
    socket.on('menu:updated', () => void loadOrders());
    return () => {
      socket.disconnect();
    };
  }, [token, loadOrders]);

  const handleTransition = async (orderId: number, targetStatus: 'ACCEPTED' | 'PREPARING' | 'READY') => {
    if (busyOrderId === orderId) return;
    setErrorMsg('');
    setBusyOrderId(orderId);
    try {
      await apiFetch(`/api/chef/orders/${orderId}/status`, {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({ status: targetStatus }),
      });
      await loadOrders();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Status update failed');
      await loadOrders();
    } finally {
      setBusyOrderId(null);
    }
  };

  const markNotificationsRead = async () => {
    setShowAlerts((v) => !v);
    await apiFetch('/api/chef/notifications/read', { method: 'POST', staffToken: token });
    await loadOrders();
  };

  const counts = useMemo(() => {
    return {
      placed: orders.filter((o) => o.status === 'PLACED' || o.status === 'ACCEPTED').length,
      preparing: orders.filter((o) => o.status === 'PREPARING').length,
      completed: orders.filter((o) => o.status === 'READY' || o.status === 'SERVED').length,
      active: orders.filter((o) => ['PLACED', 'ACCEPTED', 'PREPARING'].includes(o.status)).length,
    };
  }, [orders]);

  const filteredOrders = useMemo(() => {
    return orders.filter((o) => {
      if (statusTab === 'ACTIVE' && !['PLACED', 'ACCEPTED', 'PREPARING'].includes(o.status)) return false;
      if (statusTab === 'PLACED' && !['PLACED', 'ACCEPTED'].includes(o.status)) return false;
      if (statusTab === 'PREPARING' && o.status !== 'PREPARING') return false;
      if (statusTab === 'COMPLETED' && !['READY', 'SERVED'].includes(o.status)) return false;

      if (priorityFilter !== 'ALL' && o.priority !== priorityFilter) return false;
      if (categoryFilter !== 'ALL' && !o.items.some((i) => i.category_id === categoryFilter)) return false;
      return true;
    });
  }, [orders, statusTab, priorityFilter, categoryFilter]);

  const unreadCount = notifications.filter((n) => n.is_read === 0).length;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 max-w-md mx-auto border-x border-slate-200 pb-24">
      {/* Reference 4 Light Mobile Kitchen Header */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200 px-4 pt-3.5 pb-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-orange-100 text-orange-600 flex items-center justify-center">
              <ChefHat className="w-5 h-5" />
            </div>
            <div>
              <h1 className="font-extrabold text-base text-slate-900 leading-tight">Kitchen Orders</h1>
              <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                <span>{user?.fullName}</span>
                <span>•</span>
                {socketConnected ? (
                  <span className="inline-flex items-center gap-1 text-emerald-600 font-semibold">
                    <Wifi className="w-3 h-3" /> Live
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-amber-600">
                    <WifiOff className="w-3 h-3" /> Reconnecting
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadOrders()}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => void markNotificationsRead()}
              className="relative p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 px-1.5 py-0.2 rounded-full bg-rose-600 text-white text-[10px] font-bold">
                  {unreadCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => void logout()}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
              title="Logout"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Orange Category Filter Pills (Reference 4) */}
        <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setCategoryFilter('ALL')}
            className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 cursor-pointer ${
              categoryFilter === 'ALL'
                ? 'bg-orange-600 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            All
          </button>
          {categories.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCategoryFilter(c.id)}
              className={`px-3 py-1 rounded-full text-xs font-semibold shrink-0 cursor-pointer ${
                categoryFilter === c.id
                  ? 'bg-orange-600 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {c.name}
            </button>
          ))}
        </div>

        {/* Subheader: Active Count + Priority Filter */}
        <div className="mt-2 flex items-center justify-between">
          <div className="text-xs font-extrabold text-slate-800">
            {counts.active} <span className="font-medium text-slate-500">Active Orders</span>
          </div>
          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value as typeof priorityFilter)}
            className="px-2.5 py-1 rounded-lg bg-slate-100 text-[11px] font-bold text-slate-700"
          >
            <option value="ALL">All Priorities</option>
            <option value="RUSH">RUSH Only</option>
            <option value="HIGH">HIGH</option>
            <option value="NORMAL">NORMAL</option>
          </select>
        </div>
      </header>

      <div className="p-4 space-y-3">
        {showAlerts && (
          <div className="p-3 rounded-2xl bg-white border border-slate-200 shadow-xs space-y-2">
            <div className="flex items-center justify-between text-xs font-bold text-slate-800">
              <span>Kitchen Notifications</span>
              <button type="button" onClick={() => setShowAlerts(false)} className="cursor-pointer">
                Close
              </button>
            </div>
            {notifications.length === 0 ? (
              <p className="text-xs text-slate-400">No alerts yet.</p>
            ) : (
              notifications.slice(0, 5).map((n) => (
                <div key={n.id} className="text-xs border-t border-slate-100 pt-1.5">
                  <div className="font-semibold text-slate-800">{n.title}</div>
                  <div className="text-slate-500">{n.message}</div>
                </div>
              ))
            )}
          </div>
        )}

        {/* Reference 4 Amber Volume Banner when pending orders exist */}
        {counts.placed > 0 && statusTab === 'ACTIVE' && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-center gap-2.5 text-xs">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <div>
              <div className="font-bold text-amber-950">Incoming kitchen queue</div>
              <div className="text-amber-800">
                {counts.placed} order(s) pending preparation
              </div>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Order Cards (Reference 4 Style) */}
        {filteredOrders.length === 0 ? (
          <div className="rounded-2xl bg-white border border-slate-200 p-8 text-center text-slate-400 space-y-2">
            <UtensilsCrossed className="w-8 h-8 mx-auto text-slate-300" />
            <p className="text-sm font-semibold">No orders in this queue</p>
          </div>
        ) : (
          filteredOrders.map((order) => {
            const isBusy = busyOrderId === order.id;
            const isUrgent = order.priority === 'RUSH' || order.priority === 'HIGH';

            return (
              <div
                key={order.id}
                className="rounded-2xl bg-white border border-slate-200 shadow-2xs p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-extrabold text-base text-slate-900">#{order.id}</span>
                      <span className="text-xs font-semibold text-slate-600">
                        Table {order.table_number}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center gap-1 mt-0.5">
                      <Clock className="w-3 h-3" /> Time in: {formatTimeAgo(order.created_at)}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {isUrgent && (
                      <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-600 text-[10px] font-bold flex items-center gap-1">
                        <Flame className="w-3 h-3" /> {order.priority}
                      </span>
                    )}
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        order.status === 'PREPARING'
                          ? 'bg-indigo-100 text-indigo-800'
                          : order.status === 'READY'
                          ? 'bg-emerald-100 text-emerald-800'
                          : order.status === 'SERVED'
                          ? 'bg-slate-100 text-slate-600'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {order.status}
                    </span>
                  </div>
                </div>

                {/* Dish list + indented prep instructions */}
                <div className="space-y-2 border-t border-slate-100 pt-2.5">
                  {order.items.map((item) => (
                    <div key={item.id}>
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-slate-800">
                          <span
                            className={`inline-block w-2 h-2 rounded-full mr-1.5 ${
                              item.diet_type === 'VEG' ? 'bg-emerald-600' : 'bg-rose-600'
                            }`}
                          />
                          {item.item_name_snapshot}{' '}
                          <span className="text-orange-600 font-extrabold">×{item.quantity}</span>
                        </span>
                        <span className="text-[10px] text-slate-400">{item.category_name}</span>
                      </div>
                      {item.instruction && (
                        <p className="text-[11px] text-slate-500 pl-3.5 mt-0.5 font-medium">
                          {item.instruction}
                        </p>
                      )}
                    </div>
                  ))}
                  {order.orderNotes.length > 0 && (
                    <p className="text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2 py-1 font-medium">
                      Note: {order.orderNotes.join(' • ')}
                    </p>
                  )}
                </div>

                {/* Reference 4 Side-by-Side Large Action Buttons */}
                <div className="grid grid-cols-2 gap-2 pt-1">
                  {order.status === 'PLACED' && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleTransition(order.id, 'ACCEPTED')}
                      className="py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs cursor-pointer disabled:opacity-40"
                    >
                      Accept Order
                    </button>
                  )}

                  {(order.status === 'PLACED' || order.status === 'ACCEPTED') && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleTransition(order.id, 'PREPARING')}
                      className={`py-2.5 rounded-xl bg-[#3740B0] hover:bg-[#2d3596] text-white font-bold text-xs cursor-pointer disabled:opacity-40 ${
                        order.status === 'ACCEPTED' ? 'col-span-2' : ''
                      }`}
                    >
                      In Progress
                    </button>
                  )}

                  {order.status === 'PREPARING' && (
                    <>
                      <div className="py-2.5 rounded-xl bg-[#3740B0] text-white font-bold text-xs flex items-center justify-center gap-1.5 opacity-85">
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        In Progress
                      </div>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleTransition(order.id, 'READY')}
                        className="py-2.5 rounded-xl border-2 border-emerald-600 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Check className="w-4 h-4" />
                        Ready
                      </button>
                    </>
                  )}

                  {(order.status === 'READY' || order.status === 'SERVED') && (
                    <div className="col-span-2 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-center text-xs font-bold">
                      {order.status === 'READY' ? 'Ready — Waiter Notified' : 'Served to Guest'}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Reference 4 Bottom Kitchen Navigation */}
      <nav className="fixed bottom-0 inset-x-0 max-w-md mx-auto bg-white border-t border-slate-200 grid grid-cols-4 py-2 z-40">
        {[
          { id: 'ACTIVE', label: `Active (${counts.active})`, icon: ClipboardList },
          { id: 'PLACED', label: `Pending (${counts.placed})`, icon: Clock },
          { id: 'PREPARING', label: `Cooking (${counts.preparing})`, icon: Flame },
          { id: 'COMPLETED', label: `Done (${counts.completed})`, icon: CheckCircle2 },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = statusTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusTab(tab.id as typeof statusTab)}
              className={`flex flex-col items-center gap-0.5 py-1 text-[11px] font-bold cursor-pointer ${
                active ? 'text-orange-600' : 'text-slate-400 hover:text-slate-600'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
