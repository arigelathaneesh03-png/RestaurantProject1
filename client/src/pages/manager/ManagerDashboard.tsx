import React, { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Utensils,
  Users,
  Tag,
  QrCode,
  History,
  MessageSquareHeart,
  Sparkles,
  LogOut,
  Plus,
  Download,
  RefreshCw,
  Search,
  AlertCircle,
  Upload,
  Wifi,
  WifiOff,
  IndianRupee,
  Bell,
  Settings,
  Pencil,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Cell,
} from 'recharts';
import {
  apiFetch,
  createSocketConnection,
  formatMoney,
  formatTimeAgo,
  resolveAssetUrl,
} from '../../api/client';
import { useAuth } from '../../context/AuthContext';

type ManagerSection =
  | 'overview'
  | 'menu'
  | 'staff'
  | 'offers'
  | 'qrcodes'
  | 'orders'
  | 'feedback'
  | 'ai'
  | 'settings';

interface OverviewResponse {
  kpis: {
    today_revenue_cents: number;
    total_revenue_cents: number;
    total_orders: number;
    active_orders: number;
    total_bills: number;
    avg_order_value_cents: number;
    total_expenses_cents: number;
    total_tips_cents: number;
    net_profit_cents: number;
  };
  chartSeries: Array<{ label: string; revenue_cents: number; payment_count: number }>;
  orderStatsByStatus: Array<{ status: string; count: number }>;
  bestSelling: Array<{
    id: number;
    name: string;
    category_name: string;
    units_sold: number;
    revenue_cents: number;
    avg_rating: number;
  }>;
  leastSelling: Array<{
    id: number;
    name: string;
    category_name: string;
    units_sold: number;
    revenue_cents: number;
  }>;
  popularCategories: Array<{ id: number; name: string; units_sold: number; revenue_cents: number }>;
  recentOrders: Array<{
    id: number;
    table_number: string;
    status: string;
    priority: string;
    total_cents: number;
    created_at: string;
  }>;
  expenses: Array<{
    id: number;
    category: string;
    description: string;
    amount_cents: number;
    incurred_on: string;
  }>;
  integrations: {
    phonePe: { configured: boolean; missing: string[] };
    upi: { configured: boolean; missing: string[] };
    aiRecommendations: { configured: boolean; missing: string[] };
  };
}

export function ManagerDashboard() {
  const { user, token, logout } = useAuth();
  const [section, setSection] = useState<ManagerSection>('overview');
  const [period, setPeriod] = useState<'daily' | 'weekly' | 'monthly'>('daily');
  const [socketConnected, setSocketConnected] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');

  // Overview state
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [expCategory, setExpCategory] = useState('Ingredients');
  const [expDesc, setExpDesc] = useState('');
  const [expRupees, setExpRupees] = useState('');
  const [expDate, setExpDate] = useState(() => new Date().toISOString().slice(0, 10));

  // Menu state
  const [categories, setCategories] = useState<Array<{ id: number; name: string }>>([]);
  const [menuItems, setMenuItems] = useState<Array<Record<string, unknown>>>([]);
  const [newDish, setNewDish] = useState({
    categoryId: 1,
    name: '',
    description: '',
    priceRupees: '',
    dietType: 'VEG' as 'VEG' | 'NON_VEG',
    imageUrl: '/uploads/seed/paneer-tikka.svg',
    isCombo: false,
  });

  // Staff state
  const [staffList, setStaffList] = useState<Array<Record<string, unknown>>>([]);
  const [newStaff, setNewStaff] = useState({
    fullName: '',
    email: '',
    password: 'Password123!',
    role: 'WAITER' as 'CHEF' | 'WAITER' | 'MANAGER',
    phone: '',
    shift: 'DAY',
    specialty: '',
  });

  // Offers state
  const [offers, setOffers] = useState<Array<Record<string, unknown>>>([]);
  const [newOffer, setNewOffer] = useState({
    title: '',
    description: '',
    offerType: 'PERCENT_DISCOUNT' as 'PERCENT_DISCOUNT' | 'FLAT_DISCOUNT' | 'COMBO',
    discountPercent: '10',
    discountRupees: '0',
    minOrderRupees: '500',
    validFrom: new Date().toISOString().slice(0, 10),
    validUntil: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
  });

  // QR Codes state
  const [qrTables, setQrTables] = useState<Array<Record<string, unknown>>>([]);
  const [newTableNum, setNewTableNum] = useState('');
  const [newTableCap, setNewTableCap] = useState('4');

  // Order History state
  const [orderHistory, setOrderHistory] = useState<Array<Record<string, unknown>>>([]);
  const [orderQuery, setOrderQuery] = useState('');
  const [orderStatusFilter, setOrderStatusFilter] = useState('ALL');

  // Feedback state
  const [feedbackData, setFeedbackData] = useState<{
    reviews: Array<Record<string, unknown>>;
    tips: Array<Record<string, unknown>>;
  }>({ reviews: [], tips: [] });

  // AI Recommendations state
  const [aiResult, setAiResult] = useState('');
  const [aiLoading, setAiLoading] = useState(false);

  // Edit Dish / Edit Staff / Restaurant Settings state
  const [editingDish, setEditingDish] = useState<{
    id: number;
    categoryId: number;
    name: string;
    description: string;
    priceRupees: string;
    dietType: 'VEG' | 'NON_VEG';
    imageUrl: string;
    isCombo: boolean;
  } | null>(null);

  const [editingStaff, setEditingStaff] = useState<{
    staffId: number;
    fullName: string;
    phone: string;
    shift: string;
    specialty: string;
    role: 'CHEF' | 'WAITER' | 'MANAGER';
  } | null>(null);

  const [restaurantForm, setRestaurantForm] = useState({
    name: '',
    address: '',
    phone: '',
    taxRatePct: '5',
  });
  const [integrationsStatus, setIntegrationsStatus] = useState<OverviewResponse['integrations'] | null>(null);

  const currency = user?.currency ?? 'INR';

  const loadOverview = useCallback(async () => {
    try {
      const [ovData, stData] = await Promise.all([
        apiFetch<OverviewResponse>(`/api/manager/overview?period=${period}`, { staffToken: token }),
        apiFetch<{ staff: Array<Record<string, unknown>> }>('/api/manager/staff', { staffToken: token }),
      ]);
      setOverview(ovData);
      setStaffList(stData.staff);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load analytics');
    }
  }, [period, token]);

  const loadSectionData = useCallback(
    async (sec: ManagerSection) => {
      try {
        if (sec === 'overview') {
          await loadOverview();
        } else if (sec === 'menu') {
          const data = await apiFetch<{
            categories: Array<{ id: number; name: string }>;
            items: Array<Record<string, unknown>>;
          }>('/api/manager/menu', { staffToken: token });
          setCategories(data.categories);
          setMenuItems(data.items);
          if (data.categories[0]) {
            setNewDish((d) => ({ ...d, categoryId: d.categoryId || data.categories[0].id }));
          }
        } else if (sec === 'staff') {
          const data = await apiFetch<{ staff: Array<Record<string, unknown>> }>('/api/manager/staff', {
            staffToken: token,
          });
          setStaffList(data.staff);
        } else if (sec === 'offers') {
          const data = await apiFetch<{ offers: Array<Record<string, unknown>> }>('/api/manager/offers', {
            staffToken: token,
          });
          setOffers(data.offers);
        } else if (sec === 'qrcodes') {
          const data = await apiFetch<{ tables: Array<Record<string, unknown>> }>('/api/manager/qr-codes', {
            staffToken: token,
          });
          setQrTables(data.tables);
        } else if (sec === 'orders') {
          const data = await apiFetch<{ orders: Array<Record<string, unknown>> }>(
            `/api/manager/orders?q=${encodeURIComponent(orderQuery)}&status=${orderStatusFilter}`,
            { staffToken: token }
          );
          setOrderHistory(data.orders);
        } else if (sec === 'feedback') {
          const data = await apiFetch<{
            reviews: Array<Record<string, unknown>>;
            tips: Array<Record<string, unknown>>;
          }>('/api/manager/feedback', { staffToken: token });
          setFeedbackData(data);
        } else if (sec === 'settings') {
          const data = await apiFetch<{
            restaurant: { name: string; address: string; phone: string; tax_rate: number };
            integrations: OverviewResponse['integrations'];
          }>('/api/manager/restaurant', { staffToken: token });
          setRestaurantForm({
            name: data.restaurant.name,
            address: data.restaurant.address,
            phone: data.restaurant.phone,
            taxRatePct: String(Math.round(data.restaurant.tax_rate * 10000) / 100),
          });
          setIntegrationsStatus(data.integrations);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load section');
      }
    },
    [loadOverview, token, orderQuery, orderStatusFilter]
  );

  useEffect(() => {
    void loadSectionData(section);
  }, [section, loadSectionData]);

  useEffect(() => {
    const socket = createSocketConnection({ staffToken: token });
    socket.on('connect', () => {
      setSocketConnected(true);
      void loadSectionData(section);
    });
    socket.on('disconnect', () => setSocketConnected(false));

    const sync = () => {
      if (section === 'overview' || section === 'orders' || section === 'feedback') {
        void loadSectionData(section);
      }
    };
    socket.on('order:created', sync);
    socket.on('order:updated', sync);
    socket.on('payment:verified', sync);
    socket.on('review:submitted', sync);

    return () => {
      socket.disconnect();
    };
  }, [token, section, loadSectionData]);

  const handleAddExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/manager/expenses', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({
          category: expCategory,
          description: expDesc,
          amountCents: Math.round(Number(expRupees) * 100),
          incurredOn: expDate,
        }),
      });
      setExpDesc('');
      setExpRupees('');
      setInfoMsg('Expense recorded in database.');
      await loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not add expense');
    }
  };

  const handleDishImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg('');
    try {
      const form = new FormData();
      form.append('image', file);
      const res = await apiFetch<{ imageUrl: string }>('/api/manager/menu/upload-image', {
        method: 'POST',
        staffToken: token,
        body: form,
      });
      setNewDish((d) => ({ ...d, imageUrl: res.imageUrl }));
      setInfoMsg('Image uploaded securely.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Image upload failed');
    }
  };

  const handleCreateDish = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/manager/menu', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({
          categoryId: Number(newDish.categoryId),
          name: newDish.name,
          description: newDish.description,
          priceCents: Math.round(Number(newDish.priceRupees) * 100),
          dietType: newDish.dietType,
          imageUrl: newDish.imageUrl,
          isCombo: newDish.isCombo,
          isAvailable: true,
        }),
      });
      setNewDish({
        categoryId: categories[0]?.id ?? 1,
        name: '',
        description: '',
        priceRupees: '',
        dietType: 'VEG',
        imageUrl: '/uploads/seed/paneer-tikka.svg',
        isCombo: false,
      });
      setInfoMsg('Dish added to menu.');
      await loadSectionData('menu');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create dish');
    }
  };

  const toggleDishAvailability = async (foodId: number, currentAvailable: boolean) => {
    await apiFetch(`/api/manager/menu/${foodId}`, {
      method: 'PATCH',
      staffToken: token,
      body: JSON.stringify({
        isAvailable: !currentAvailable,
        unavailableReason: currentAvailable ? 'Marked unavailable by manager' : '',
      }),
    });
    await loadSectionData('menu');
  };

  const handleSaveDishEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDish) return;
    setErrorMsg('');
    try {
      const priceCents = Math.round(Number(editingDish.priceRupees) * 100);
      await apiFetch(`/api/manager/menu/${editingDish.id}`, {
        method: 'PATCH',
        staffToken: token,
        body: JSON.stringify({
          categoryId: Number(editingDish.categoryId),
          name: editingDish.name,
          description: editingDish.description,
          priceCents,
          dietType: editingDish.dietType,
          imageUrl: editingDish.imageUrl,
          isCombo: editingDish.isCombo,
        }),
      });
      setEditingDish(null);
      setInfoMsg('Dish updated.');
      await loadSectionData('menu');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update dish');
    }
  };

  const handleSaveStaffEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingStaff) return;
    setErrorMsg('');
    try {
      await apiFetch(`/api/manager/staff/${editingStaff.staffId}`, {
        method: 'PATCH',
        staffToken: token,
        body: JSON.stringify({
          fullName: editingStaff.fullName,
          phone: editingStaff.phone,
          shift: editingStaff.shift,
          specialty: editingStaff.specialty,
          role: editingStaff.role,
        }),
      });
      setEditingStaff(null);
      setInfoMsg('Staff details updated.');
      await loadSectionData('staff');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update staff');
    }
  };

  const handleSaveRestaurant = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/manager/restaurant', {
        method: 'PATCH',
        staffToken: token,
        body: JSON.stringify({
          name: restaurantForm.name,
          address: restaurantForm.address,
          phone: restaurantForm.phone,
          taxRate: Math.max(0, Number(restaurantForm.taxRatePct) / 100),
        }),
      });
      setInfoMsg('Restaurant settings updated.');
      await loadSectionData('settings');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update restaurant settings');
    }
  };

  const handleCreateStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/manager/staff', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify(newStaff),
      });
      setNewStaff({
        fullName: '',
        email: '',
        password: 'Password123!',
        role: 'WAITER',
        phone: '',
        shift: 'DAY',
        specialty: '',
      });
      setInfoMsg('Staff account created.');
      await loadSectionData('staff');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create staff');
    }
  };

  const toggleStaffActive = async (staffId: number, currentlyActive: boolean) => {
    setErrorMsg('');
    try {
      await apiFetch(`/api/manager/staff/${staffId}`, {
        method: 'PATCH',
        staffToken: token,
        body: JSON.stringify({ isActive: !currentlyActive }),
      });
      await loadSectionData('staff');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not update staff');
    }
  };

  const changeStaffRole = async (staffId: number, role: string) => {
    await apiFetch(`/api/manager/staff/${staffId}`, {
      method: 'PATCH',
      staffToken: token,
      body: JSON.stringify({ role }),
    });
    await loadSectionData('staff');
  };

  const handleCreateOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/manager/offers', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({
          title: newOffer.title,
          description: newOffer.description,
          offerType: newOffer.offerType,
          discountPercent: Number(newOffer.discountPercent || 0),
          discountCents: Math.round(Number(newOffer.discountRupees || 0) * 100),
          minOrderCents: Math.round(Number(newOffer.minOrderRupees || 0) * 100),
          validFrom: `${newOffer.validFrom} 00:00:00`,
          validUntil: `${newOffer.validUntil} 23:59:59`,
          isActive: true,
        }),
      });
      setNewOffer({ ...newOffer, title: '', description: '' });
      setInfoMsg('Offer activated.');
      await loadSectionData('offers');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create offer');
    }
  };

  const toggleOffer = async (offerId: number, currentActive: boolean) => {
    await apiFetch(`/api/manager/offers/${offerId}`, {
      method: 'PATCH',
      staffToken: token,
      body: JSON.stringify({ isActive: !currentActive }),
    });
    await loadSectionData('offers');
  };

  const handleCreateTable = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/manager/tables', {
        method: 'POST',
        staffToken: token,
        body: JSON.stringify({
          tableNumber: newTableNum,
          capacity: Number(newTableCap || 4),
        }),
      });
      setNewTableNum('');
      setInfoMsg('Table & signed QR code created.');
      await loadSectionData('qrcodes');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add table');
    }
  };

  const handleRotateQr = async (tableId: number) => {
    await apiFetch(`/api/manager/qr-codes/${tableId}/rotate`, {
      method: 'POST',
      staffToken: token,
    });
    setInfoMsg('QR code rotated with new HMAC signature.');
    await loadSectionData('qrcodes');
  };

  const handleRunAiInsights = async () => {
    setErrorMsg('');
    setAiResult('');
    setAiLoading(true);
    try {
      const res = await apiFetch<{ recommendations: string }>('/api/manager/ai-recommendations', {
        method: 'POST',
        staffToken: token,
      });
      setAiResult(res.recommendations);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'AI analysis unavailable');
    } finally {
      setAiLoading(false);
    }
  };

  const navItems: Array<{
    id: ManagerSection;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'overview', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'orders', label: 'Order', icon: History },
    { id: 'menu', label: 'Food Menu', icon: Utensils },
    { id: 'staff', label: 'Staff', icon: Users },
    { id: 'offers', label: 'Offers', icon: Tag },
    { id: 'qrcodes', label: 'QR Codes', icon: QrCode },
    { id: 'feedback', label: 'Feedback', icon: MessageSquareHeart },
    { id: 'ai', label: 'AI Insights', icon: Sparkles },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const maxChartRev = Math.max(
    1,
    ...(overview?.chartSeries.map((c) => c.revenue_cents) ?? [0])
  );
  const maxBestSold = Math.max(1, ...(overview?.bestSelling.map((b) => b.units_sold) ?? [1]));

  return (
    <div className="min-h-screen bg-[#FAF5F2] text-stone-900 flex flex-col lg:flex-row">
      {/* Reference 3 Crisp White Left Sidebar */}
      <aside className="lg:w-60 bg-white border-b lg:border-b-0 lg:border-r border-[#EFE5DF] shrink-0 flex flex-col justify-between">
        <div>
          <div className="p-5 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-full bg-[#E55A3C] text-white font-black text-sm flex items-center justify-center">
                R
              </div>
              <div>
                <div className="font-extrabold text-sm text-stone-900 leading-tight">RES Suite</div>
                <div className="text-[11px] text-stone-400 truncate max-w-[130px]">
                  {user?.restaurantName}
                </div>
              </div>
            </div>
            {socketConnected ? (
              <Wifi className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <WifiOff className="w-3.5 h-3.5 text-amber-500" />
            )}
          </div>

          <nav className="px-3 pb-3 flex lg:flex-col gap-1 overflow-x-auto">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl text-xs font-semibold shrink-0 transition cursor-pointer ${
                    active
                      ? 'bg-[#FDF1ED] text-[#E55A3C] font-bold border border-[#F8D9CE]'
                      : 'text-stone-500 hover:bg-stone-50 hover:text-stone-900'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="hidden lg:block p-4 space-y-3 border-t border-[#EFE5DF]">
          <div className="rounded-2xl bg-gradient-to-br from-stone-900 to-stone-800 text-white p-3.5 space-y-2">
            <div className="text-xs font-bold">Real-Time Kitchen &amp; Floor Sync</div>
            <p className="text-[11px] text-stone-300 leading-snug">
              Live database P&amp;L, staff RBAC &amp; table QR security active.
            </p>
            <button
              type="button"
              onClick={() => setSection('ai')}
              className="w-full py-1.5 rounded-lg bg-[#E55A3C] hover:bg-[#d34b2e] text-white text-[11px] font-bold cursor-pointer"
            >
              Open AI Insights
            </button>
          </div>

          <button
            type="button"
            onClick={() => void logout()}
            className="w-full py-2 px-3 rounded-xl border border-stone-200 text-xs font-semibold text-stone-600 hover:bg-stone-50 flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" /> Sign Out
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Reference 3 Top Bar */}
        <header className="bg-white/80 backdrop-blur border-b border-[#EFE5DF] px-4 sm:px-6 py-3.5 flex items-center justify-between gap-4">
          <h1 className="text-lg sm:text-xl font-extrabold text-stone-900">
            {navItems.find((n) => n.id === section)?.label ?? 'Overview'}
          </h1>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setSection('orders')}
              className="w-9 h-9 rounded-full bg-[#FAF5F2] border border-[#EFE5DF] flex items-center justify-center text-stone-600 hover:text-stone-900 cursor-pointer"
              title="Search Orders"
            >
              <Search className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setSection('feedback')}
              className="w-9 h-9 rounded-full bg-[#FAF5F2] border border-[#EFE5DF] flex items-center justify-center text-stone-600 hover:text-stone-900 cursor-pointer"
              title="Customer Feedback"
            >
              <Bell className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 pl-2 border-l border-[#EFE5DF]">
              <div className="w-8 h-8 rounded-full bg-[#E55A3C]/15 text-[#E55A3C] font-extrabold text-xs flex items-center justify-center">
                {(user?.fullName ?? 'M').slice(0, 2).toUpperCase()}
              </div>
              <div className="hidden sm:block text-xs leading-tight">
                <div className="font-bold text-stone-900">{user?.fullName}</div>
                <div className="text-[11px] text-stone-400">Manager</div>
              </div>
              <button
                type="button"
                onClick={() => void logout()}
                className="lg:hidden p-1.5 rounded-lg bg-stone-100 text-stone-600 cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 space-y-5 overflow-y-auto">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
          {infoMsg && (
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between">
              <span>{infoMsg}</span>
              <button type="button" onClick={() => setInfoMsg('')} className="font-bold cursor-pointer">
                ×
              </button>
            </div>
          )}

          {/* OVERVIEW (Reference 3 Layout) */}
          {section === 'overview' && overview && (
            <div className="space-y-5">
              {/* Top Row: Left 3 KPIs + Chart + Top Items | Right POS Overview + Staff On Duty */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
                {/* Left 8 Columns */}
                <div className="xl:col-span-8 space-y-5">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="bg-white rounded-2xl border border-[#EFE5DF] p-4 shadow-2xs">
                      <div className="text-xs text-stone-500 font-medium">Today&apos;s Revenue</div>
                      <div className="mt-2 flex items-baseline justify-between">
                        <span className="text-2xl font-black text-stone-900">
                          {formatMoney(overview.kpis.today_revenue_cents, currency)}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-[10px] font-bold">
                          Verified
                        </span>
                      </div>
                    </div>

                    <div className="bg-white rounded-2xl border border-[#EFE5DF] p-4 shadow-2xs">
                      <div className="text-xs text-stone-500 font-medium">Total Orders</div>
                      <div className="mt-2 flex items-baseline justify-between">
                        <span className="text-2xl font-black text-stone-900">
                          {overview.kpis.total_orders}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-[10px] font-bold">
                          DB Total
                        </span>
                      </div>
                    </div>

                    <div className="bg-white rounded-2xl border border-[#EFE5DF] p-4 shadow-2xs">
                      <div className="text-xs text-stone-500 font-medium">Active Orders</div>
                      <div className="mt-2 flex items-baseline justify-between">
                        <span className="text-2xl font-black text-stone-900">
                          {overview.kpis.active_orders}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-[#FDF1ED] text-[#E55A3C] text-[10px] font-bold">
                          In Kitchen
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Chart + Best-Selling Panel */}
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                    <div className="lg:col-span-7 bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="text-xs text-stone-500 font-medium">Verified Revenue</div>
                          <div className="text-xl font-black text-stone-900">
                            {formatMoney(overview.kpis.total_revenue_cents, currency)}
                          </div>
                        </div>
                        <div className="flex gap-1 bg-[#FAF5F2] p-1 rounded-xl border border-[#EFE5DF]">
                          {(['daily', 'weekly', 'monthly'] as const).map((p) => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => setPeriod(p)}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold capitalize cursor-pointer ${
                                period === p ? 'bg-[#E55A3C] text-white' : 'text-stone-500'
                              }`}
                            >
                              {p}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="h-56">
                        <ResponsiveContainer width="100%" height="100%">
                          <BarChart
                            data={overview.chartSeries.map((c) => ({
                              label: c.label,
                              revenue: Math.round(c.revenue_cents / 100),
                              rawCents: c.revenue_cents,
                            }))}
                          >
                            <CartesianGrid strokeDasharray="3 3" stroke="#f3eae5" vertical={false} />
                            <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                            <YAxis tick={{ fontSize: 10 }} />
                            <Tooltip />
                            <Bar dataKey="revenue" radius={[8, 8, 0, 0]}>
                              {overview.chartSeries.map((entry, idx) => (
                                <Cell
                                  key={`bar-${idx}`}
                                  fill={entry.revenue_cents === maxChartRev ? '#E55A3C' : '#F4C5B8'}
                                />
                              ))}
                            </Bar>
                          </BarChart>
                        </ResponsiveContainer>
                      </div>
                    </div>

                    <div className="lg:col-span-5 bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                      <h3 className="font-bold text-sm text-stone-900">Best-Selling Dishes</h3>
                      <div className="space-y-2.5">
                        {overview.bestSelling.slice(0, 4).map((item) => {
                          const pct = Math.round((item.units_sold / maxBestSold) * 100);
                          return (
                            <div
                              key={item.id}
                              className="p-2.5 rounded-xl bg-[#FAF5F2] flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="font-bold text-xs text-stone-900 truncate">{item.name}</div>
                                <div className="text-[10px] text-stone-500">
                                  {item.units_sold} sold • ★ {item.avg_rating || 'New'}
                                </div>
                              </div>
                              <span className="text-xs font-extrabold text-[#E55A3C]">{pct}%</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Right 4 Columns: POS Overview Donut Gauge */}
                <div className="xl:col-span-4 bg-white rounded-2xl border border-[#EFE5DF] p-5 flex flex-col justify-between space-y-4">
                  <div>
                    <div className="flex items-center justify-between">
                      <h3 className="font-bold text-sm text-stone-900">POS Overview</h3>
                      <span className="text-[11px] text-stone-400 font-semibold">Live P&amp;L</span>
                    </div>

                    <div className="mt-4 grid grid-cols-3 gap-2 text-center">
                      <div>
                        <div className="text-[10px] text-stone-400">Total Bill</div>
                        <div className="font-extrabold text-sm">{overview.kpis.total_bills}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-stone-400">AVG Value</div>
                        <div className="font-extrabold text-sm">
                          {formatMoney(overview.kpis.avg_order_value_cents, currency)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-stone-400">Tips</div>
                        <div className="font-extrabold text-sm">
                          {formatMoney(overview.kpis.total_tips_cents, currency)}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Ring Gauge */}
                  <div className="relative w-44 h-44 mx-auto flex items-center justify-center">
                    <svg viewBox="0 0 120 120" className="w-full h-full -rotate-90">
                      <circle cx="60" cy="60" r="48" fill="none" stroke="#F8E2DA" strokeWidth="14" />
                      <circle
                        cx="60"
                        cy="60"
                        r="48"
                        fill="none"
                        stroke="#E55A3C"
                        strokeWidth="14"
                        strokeDasharray="301.6"
                        strokeDashoffset={
                          overview.kpis.total_revenue_cents > 0
                            ? Math.max(
                                30,
                                301.6 *
                                  (1 -
                                    Math.min(
                                      1,
                                      Math.max(0, overview.kpis.net_profit_cents) /
                                        overview.kpis.total_revenue_cents
                                    ))
                              )
                            : 240
                        }
                        strokeLinecap="round"
                      />
                    </svg>
                    <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                      <div className="text-lg font-black text-stone-900">
                        {formatMoney(overview.kpis.net_profit_cents, currency)}
                      </div>
                      <div className="text-[10px] text-stone-400 font-semibold">Net Profit (Rev - Exp)</div>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-[11px] text-stone-600">
                      <span>Expenses: {formatMoney(overview.kpis.total_expenses_cents, currency)}</span>
                      <span>Rev: {formatMoney(overview.kpis.total_revenue_cents, currency)}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSection('orders')}
                      className="w-full py-2 rounded-xl border border-[#F2C3B5] text-[#E55A3C] text-xs font-bold hover:bg-[#FDF1ED] cursor-pointer"
                    >
                      View Details
                    </button>
                  </div>
                </div>
              </div>

              {/* Bottom Row: Recent Orders Table + Staff On Duty + Least Selling & Expense Logger */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
                <div className="xl:col-span-8 bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3 overflow-x-auto">
                  <div className="flex items-center justify-between">
                    <h3 className="font-bold text-sm text-stone-900">Recent Orders</h3>
                    <button
                      type="button"
                      onClick={() => setSection('orders')}
                      className="text-xs font-bold text-[#E55A3C] cursor-pointer"
                    >
                      View All
                    </button>
                  </div>

                  <table className="w-full text-left text-xs">
                    <thead className="bg-[#FAF5F2] text-stone-400 text-[10px] uppercase">
                      <tr>
                        <th className="p-2.5 rounded-l-lg">Order ID</th>
                        <th className="p-2.5">Table</th>
                        <th className="p-2.5">Time</th>
                        <th className="p-2.5">Total</th>
                        <th className="p-2.5 rounded-r-lg">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {overview.recentOrders.slice(0, 6).map((ord) => (
                        <tr key={ord.id}>
                          <td className="p-2.5 font-bold">#{ord.id}</td>
                          <td className="p-2.5 font-semibold">Table {ord.table_number}</td>
                          <td className="p-2.5 text-stone-500">{formatTimeAgo(ord.created_at)}</td>
                          <td className="p-2.5 font-bold">{formatMoney(ord.total_cents, currency)}</td>
                          <td className="p-2.5">
                            <span
                              className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                                ord.status === 'SERVED' || ord.status === 'READY'
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : ord.status === 'CANCELLED'
                                  ? 'bg-rose-50 text-rose-700'
                                  : 'bg-[#FDF1ED] text-[#E55A3C]'
                              }`}
                            >
                              {ord.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Staff On Duty (Reference 3) */}
                <div className="xl:col-span-4 bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-bold text-sm text-stone-900">Staff On Duty</h3>
                    <button
                      type="button"
                      onClick={() => setSection('staff')}
                      className="text-xs font-bold text-[#E55A3C] cursor-pointer"
                    >
                      Manage
                    </button>
                  </div>
                  <div className="space-y-2.5">
                    {staffList.slice(0, 5).map((s) => (
                      <div key={String(s.staff_id)} className="flex items-center justify-between text-xs">
                        <div className="flex items-center gap-2.5">
                          <span className="w-8 h-8 rounded-full bg-[#FAF5F2] border border-[#EFE5DF] font-bold text-[11px] flex items-center justify-center text-stone-700">
                            {String(s.full_name).slice(0, 2).toUpperCase()}
                          </span>
                          <div>
                            <div className="font-bold text-stone-900">{String(s.full_name)}</div>
                            <div className="text-[10px] text-stone-400">{String(s.role)}</div>
                          </div>
                        </div>
                        <span className="text-[11px] font-bold text-stone-600">{String(s.shift)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Least Selling + Popular Categories + Expense Entry */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
                <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-2.5">
                  <h3 className="font-bold text-sm">Least-Selling Items</h3>
                  {overview.leastSelling.map((item) => (
                    <div key={item.id} className="flex justify-between text-xs border-b border-stone-100 pb-1.5">
                      <span className="font-semibold">{item.name}</span>
                      <span className="text-rose-600 font-bold">{item.units_sold} sold</span>
                    </div>
                  ))}
                </div>

                <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-2.5">
                  <h3 className="font-bold text-sm">Popular Categories</h3>
                  {overview.popularCategories.map((c) => (
                    <div key={c.id} className="flex justify-between text-xs border-b border-stone-100 pb-1.5">
                      <span className="font-semibold">{c.name}</span>
                      <span className="text-stone-600">
                        {c.units_sold} sold • {formatMoney(c.revenue_cents, currency)}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                  <h3 className="font-bold text-sm flex items-center gap-1.5">
                    <IndianRupee className="w-4 h-4 text-[#E55A3C]" />
                    Record Actual Expense (P&amp;L)
                  </h3>
                  <form onSubmit={handleAddExpense} className="space-y-2">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        required
                        value={expCategory}
                        onChange={(e) => setExpCategory(e.target.value)}
                        placeholder="Category"
                        className="rounded-xl border border-stone-200 px-3 py-1.5 text-xs"
                      />
                      <input
                        type="number"
                        required
                        min={1}
                        value={expRupees}
                        onChange={(e) => setExpRupees(e.target.value)}
                        placeholder="Amount (₹)"
                        className="rounded-xl border border-stone-200 px-3 py-1.5 text-xs"
                      />
                    </div>
                    <input
                      type="text"
                      required
                      value={expDesc}
                      onChange={(e) => setExpDesc(e.target.value)}
                      placeholder="Expense description"
                      className="w-full rounded-xl border border-stone-200 px-3 py-1.5 text-xs"
                    />
                    <div className="flex gap-2">
                      <input
                        type="date"
                        value={expDate}
                        onChange={(e) => setExpDate(e.target.value)}
                        className="flex-1 rounded-xl border border-stone-200 px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="submit"
                        className="px-4 py-1.5 rounded-xl bg-[#E55A3C] text-white text-xs font-bold cursor-pointer"
                      >
                        Save
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            </div>
          )}

          {/* MENU MANAGEMENT */}
          {section === 'menu' && (
            <div className="space-y-5">
              <form onSubmit={handleCreateDish} className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-4">
                <h3 className="font-bold text-sm">Add New Dish</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <input
                    type="text"
                    required
                    placeholder="Dish name"
                    value={newDish.name}
                    onChange={(e) => setNewDish({ ...newDish, name: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <select
                    value={newDish.categoryId}
                    onChange={(e) => setNewDish({ ...newDish, categoryId: Number(e.target.value) })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <div className="flex gap-2">
                    <input
                      type="number"
                      required
                      min={1}
                      placeholder="Price (₹)"
                      value={newDish.priceRupees}
                      onChange={(e) => setNewDish({ ...newDish, priceRupees: e.target.value })}
                      className="flex-1 rounded-xl border border-stone-300 px-3 py-2 text-xs"
                    />
                    <select
                      value={newDish.dietType}
                      onChange={(e) => setNewDish({ ...newDish, dietType: e.target.value as 'VEG' | 'NON_VEG' })}
                      className="rounded-xl border border-stone-300 px-2.5 py-2 text-xs"
                    >
                      <option value="VEG">VEG</option>
                      <option value="NON_VEG">NON_VEG</option>
                    </select>
                  </div>
                </div>

                <input
                  type="text"
                  required
                  placeholder="Dish description"
                  value={newDish.description}
                  onChange={(e) => setNewDish({ ...newDish, description: e.target.value })}
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
                />

                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-[#FAF5F2] border border-[#EFE5DF] text-xs font-semibold cursor-pointer">
                    <Upload className="w-3.5 h-3.5 text-[#E55A3C]" />
                    Upload Food Image
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={(e) => void handleDishImageUpload(e)}
                      className="hidden"
                    />
                  </label>
                  <span className="text-[11px] text-stone-500 font-mono truncate max-w-xs">
                    {newDish.imageUrl}
                  </span>
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold">
                    <input
                      type="checkbox"
                      checked={newDish.isCombo}
                      onChange={(e) => setNewDish({ ...newDish, isCombo: e.target.checked })}
                    />
                    Combo Item
                  </label>
                  <button
                    type="submit"
                    className="ml-auto px-5 py-2 rounded-xl bg-[#E55A3C] hover:bg-[#d34b2e] text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" /> Save Dish
                  </button>
                </div>
              </form>

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {menuItems.map((item) => {
                  const avail = Number(item.is_available) === 1;
                  return (
                    <div key={String(item.id)} className="bg-white rounded-2xl border border-[#EFE5DF] p-4 flex gap-3">
                      <img
                        src={resolveAssetUrl(String(item.image_url))}
                        alt={String(item.name)}
                        className="w-20 h-20 rounded-xl object-cover shrink-0 bg-stone-100"
                      />
                      <div className="flex-1 min-w-0 space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="font-bold text-sm truncate">{String(item.name)}</div>
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-stone-100">
                            {String(item.diet_type)}
                          </span>
                        </div>
                        <p className="text-[11px] text-stone-500 line-clamp-2">{String(item.description)}</p>
                        <div className="flex items-center justify-between pt-1 gap-1.5">
                          <span className="font-extrabold text-sm text-stone-900">
                            {formatMoney(Number(item.price_cents), currency)}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setEditingDish({
                                  id: Number(item.id),
                                  categoryId: Number(item.category_id),
                                  name: String(item.name),
                                  description: String(item.description),
                                  priceRupees: String(Number(item.price_cents) / 100),
                                  dietType: String(item.diet_type) as 'VEG' | 'NON_VEG',
                                  imageUrl: String(item.image_url),
                                  isCombo: Number(item.is_combo) === 1,
                                })
                              }
                              className="px-2 py-1 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-700 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" /> Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => void toggleDishAvailability(Number(item.id), avail)}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                                avail ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                              }`}
                            >
                              {avail ? 'Available' : 'Unavailable'}
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* STAFF MANAGEMENT */}
          {section === 'staff' && (
            <div className="space-y-5">
              <form onSubmit={handleCreateStaff} className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                <h3 className="font-bold text-sm">Add Staff Member</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <input
                    type="text"
                    required
                    placeholder="Full name"
                    value={newStaff.fullName}
                    onChange={(e) => setNewStaff({ ...newStaff, fullName: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <input
                    type="email"
                    required
                    placeholder="Email"
                    value={newStaff.email}
                    onChange={(e) => setNewStaff({ ...newStaff, email: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <input
                    type="password"
                    required
                    minLength={8}
                    placeholder="Password"
                    value={newStaff.password}
                    onChange={(e) => setNewStaff({ ...newStaff, password: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <select
                    value={newStaff.role}
                    onChange={(e) => setNewStaff({ ...newStaff, role: e.target.value as 'CHEF' | 'WAITER' | 'MANAGER' })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  >
                    <option value="WAITER">WAITER</option>
                    <option value="CHEF">CHEF</option>
                    <option value="MANAGER">MANAGER</option>
                  </select>
                  <input
                    type="text"
                    required
                    placeholder="Phone"
                    value={newStaff.phone}
                    onChange={(e) => setNewStaff({ ...newStaff, phone: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <button
                    type="submit"
                    className="rounded-xl bg-[#E55A3C] text-white text-xs font-bold py-2 cursor-pointer"
                  >
                    Create Account
                  </button>
                </div>
              </form>

              <div className="bg-white rounded-2xl border border-[#EFE5DF] overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#FAF5F2] border-b border-[#EFE5DF] text-stone-500">
                    <tr>
                      <th className="p-3">Name</th>
                      <th className="p-3">Email</th>
                      <th className="p-3">Role</th>
                      <th className="p-3">Shift</th>
                      <th className="p-3">Status</th>
                      <th className="p-3">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {staffList.map((s) => {
                      const active = Number(s.is_active) === 1;
                      return (
                        <tr key={String(s.staff_id)}>
                          <td className="p-3 font-bold">{String(s.full_name)}</td>
                          <td className="p-3 font-mono text-stone-600">{String(s.email)}</td>
                          <td className="p-3">
                            <select
                              value={String(s.role)}
                              onChange={(e) => void changeStaffRole(Number(s.staff_id), e.target.value)}
                              className="rounded-lg border border-stone-300 px-2 py-1 text-xs font-semibold"
                            >
                              <option value="CHEF">CHEF</option>
                              <option value="WAITER">WAITER</option>
                              <option value="MANAGER">MANAGER</option>
                            </select>
                          </td>
                          <td className="p-3">{String(s.shift)}</td>
                          <td className="p-3">
                            <span
                              className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                                active ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                              }`}
                            >
                              {active ? 'ACTIVE' : 'INACTIVE'}
                            </span>
                          </td>
                          <td className="p-3 flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setEditingStaff({
                                  staffId: Number(s.staff_id),
                                  fullName: String(s.full_name),
                                  phone: String(s.phone ?? ''),
                                  shift: String(s.shift ?? 'DAY'),
                                  specialty: String(s.specialty ?? ''),
                                  role: String(s.role) as 'CHEF' | 'WAITER' | 'MANAGER',
                                })
                              }
                              className="px-2.5 py-1 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-800 text-[11px] font-semibold cursor-pointer"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => void toggleStaffActive(Number(s.staff_id), active)}
                              className="px-2.5 py-1 rounded-lg bg-stone-900 text-white text-[11px] font-semibold cursor-pointer"
                            >
                              {active ? 'Deactivate' : 'Activate'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* OFFERS */}
          {section === 'offers' && (
            <div className="space-y-5">
              <form onSubmit={handleCreateOffer} className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                <h3 className="font-bold text-sm">Create Discount / Combo Offer</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <input
                    type="text"
                    required
                    placeholder="Offer title"
                    value={newOffer.title}
                    onChange={(e) => setNewOffer({ ...newOffer, title: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <select
                    value={newOffer.offerType}
                    onChange={(e) =>
                      setNewOffer({
                        ...newOffer,
                        offerType: e.target.value as 'PERCENT_DISCOUNT' | 'FLAT_DISCOUNT' | 'COMBO',
                      })
                    }
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  >
                    <option value="PERCENT_DISCOUNT">Percentage Discount</option>
                    <option value="FLAT_DISCOUNT">Flat Discount</option>
                    <option value="COMBO">Combo Offer</option>
                  </select>
                  <input
                    type="number"
                    placeholder="Percent % or ₹ off"
                    value={newOffer.offerType === 'PERCENT_DISCOUNT' ? newOffer.discountPercent : newOffer.discountRupees}
                    onChange={(e) =>
                      newOffer.offerType === 'PERCENT_DISCOUNT'
                        ? setNewOffer({ ...newOffer, discountPercent: e.target.value })
                        : setNewOffer({ ...newOffer, discountRupees: e.target.value })
                    }
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                </div>
                <input
                  type="text"
                  required
                  placeholder="Offer description"
                  value={newOffer.description}
                  onChange={(e) => setNewOffer({ ...newOffer, description: e.target.value })}
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
                />
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <input
                    type="date"
                    value={newOffer.validFrom}
                    onChange={(e) => setNewOffer({ ...newOffer, validFrom: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <input
                    type="date"
                    value={newOffer.validUntil}
                    onChange={(e) => setNewOffer({ ...newOffer, validUntil: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <input
                    type="number"
                    placeholder="Min order (₹)"
                    value={newOffer.minOrderRupees}
                    onChange={(e) => setNewOffer({ ...newOffer, minOrderRupees: e.target.value })}
                    className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                  <button
                    type="submit"
                    className="rounded-xl bg-[#E55A3C] text-white font-bold text-xs py-2 cursor-pointer"
                  >
                    Publish Offer
                  </button>
                </div>
              </form>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {offers.map((o) => {
                  const active = Number(o.is_active) === 1;
                  return (
                    <div key={String(o.id)} className="bg-white rounded-2xl border border-[#EFE5DF] p-4 flex justify-between gap-3">
                      <div>
                        <div className="font-bold text-sm">{String(o.title)}</div>
                        <p className="text-xs text-stone-500 mt-0.5">{String(o.description)}</p>
                        <div className="text-[11px] text-stone-400 mt-1">
                          Valid: {String(o.valid_from).slice(0, 10)} → {String(o.valid_until).slice(0, 10)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void toggleOffer(Number(o.id), active)}
                        className={`h-8 px-3 rounded-lg text-xs font-bold cursor-pointer ${
                          active ? 'bg-emerald-100 text-emerald-800' : 'bg-stone-200 text-stone-600'
                        }`}
                      >
                        {active ? 'Active' : 'Paused'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* TABLE QR CODES */}
          {section === 'qrcodes' && (
            <div className="space-y-5">
              <form onSubmit={handleCreateTable} className="bg-white rounded-2xl border border-[#EFE5DF] p-5 flex flex-wrap gap-3 items-center">
                <input
                  type="text"
                  required
                  placeholder="Table # (e.g. T9)"
                  value={newTableNum}
                  onChange={(e) => setNewTableNum(e.target.value)}
                  className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
                />
                <input
                  type="number"
                  required
                  min={1}
                  placeholder="Seats"
                  value={newTableCap}
                  onChange={(e) => setNewTableCap(e.target.value)}
                  className="w-24 rounded-xl border border-stone-300 px-3 py-2 text-xs"
                />
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-[#E55A3C] text-white text-xs font-bold cursor-pointer"
                >
                  + Add Table &amp; Generate Signed QR
                </button>
              </form>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {qrTables.map((t) => (
                  <div key={String(t.table_id)} className="bg-white rounded-2xl border border-[#EFE5DF] p-4 flex flex-col items-center text-center space-y-3">
                    <div className="w-full flex items-center justify-between">
                      <span className="font-black text-base">Table {String(t.table_number)}</span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-100">
                        {String(t.table_status)}
                      </span>
                    </div>
                    {typeof t.qrDataUrl === 'string' && (
                      <img src={t.qrDataUrl} alt={`QR ${String(t.table_number)}`} className="w-44 h-44 rounded-xl border border-stone-200" />
                    )}
                    <div className="w-full flex gap-2">
                      {typeof t.qrDataUrl === 'string' && (
                        <a
                          href={t.qrDataUrl}
                          download={`table-${String(t.table_number)}-qr.png`}
                          className="flex-1 py-2 rounded-xl bg-[#E55A3C] text-white font-bold text-[11px] flex items-center justify-center gap-1"
                        >
                          <Download className="w-3.5 h-3.5" /> PNG
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRotateQr(Number(t.table_id))}
                        className="flex-1 py-2 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-800 font-bold text-[11px] flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" /> Refresh
                      </button>
                    </div>
                    {typeof t.qrPayload === 'string' && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(String(t.qrPayload));
                          setInfoMsg(`Copied signed QR payload for Table ${String(t.table_number)}.`);
                        }}
                        className="text-[11px] text-[#E55A3C] font-semibold underline cursor-pointer"
                      >
                        Copy Signed QR Payload
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ORDER HISTORY */}
          {section === 'orders' && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-3">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="w-4 h-4 text-stone-400 absolute left-3 top-2.5" />
                  <input
                    type="text"
                    value={orderQuery}
                    onChange={(e) => setOrderQuery(e.target.value)}
                    placeholder="Search order ID, table, or dish..."
                    className="w-full pl-9 pr-3 py-2 rounded-xl bg-white border border-[#EFE5DF] text-xs"
                  />
                </div>
                <select
                  value={orderStatusFilter}
                  onChange={(e) => setOrderStatusFilter(e.target.value)}
                  className="rounded-xl bg-white border border-[#EFE5DF] px-3 py-2 text-xs font-semibold"
                >
                  <option value="ALL">All Statuses</option>
                  <option value="PLACED">PLACED</option>
                  <option value="PREPARING">PREPARING</option>
                  <option value="READY">READY</option>
                  <option value="SERVED">SERVED</option>
                </select>
              </div>

              <div className="space-y-3">
                {orderHistory.map((ord) => (
                  <div key={String(ord.id)} className="bg-white rounded-2xl border border-[#EFE5DF] p-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-sm">
                        Order #{String(ord.id)} • Table {String(ord.table_number)}
                      </div>
                      <div className="flex items-center gap-2 text-xs">
                        <span className="px-2 py-0.5 rounded bg-[#FDF1ED] text-[#E55A3C] font-bold">
                          {String(ord.status)}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-stone-100 font-semibold">
                          Bill: {String(ord.bill_status ?? 'OPEN')}
                        </span>
                        {typeof ord.payment_ref === 'string' && ord.payment_ref && (
                          <span className="font-mono text-[11px] text-emerald-700">{ord.payment_ref}</span>
                        )}
                        <span className="font-extrabold">{formatMoney(Number(ord.total_cents), currency)}</span>
                      </div>
                    </div>
                    <div className="text-xs text-stone-600">
                      {(ord.items as Array<{ item_name_snapshot: string; quantity: number }>)
                        .map((i) => `${i.quantity}× ${i.item_name_snapshot}`)
                        .join(', ')}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* FEEDBACK & TIPS */}
          {section === 'feedback' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                <h3 className="font-bold text-sm">Reviews &amp; Suggestions</h3>
                {feedbackData.reviews.map((r) => (
                  <div key={String(r.id)} className="border-b border-stone-100 pb-2.5 text-xs space-y-1">
                    <div className="flex justify-between font-bold">
                      <span>
                        Table {String(r.table_number)} {r.food_item_name ? `• ${String(r.food_item_name)}` : '• Overall'}
                      </span>
                      <span className="text-[#E55A3C]">{String(r.rating)} / 5 ★</span>
                    </div>
                    {typeof r.comment === 'string' && r.comment && <p className="text-stone-700">{r.comment}</p>}
                    {typeof r.suggestion === 'string' && r.suggestion && (
                      <p className="text-stone-500 italic">Suggestion: {r.suggestion}</p>
                    )}
                  </div>
                ))}
              </div>

              <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                <h3 className="font-bold text-sm">Tips Ledger</h3>
                {feedbackData.tips.map((tp) => (
                  <div key={String(tp.id)} className="flex items-center justify-between text-xs border-b border-stone-100 pb-2">
                    <span>
                      Table {String(tp.table_number)} • Bill #{String(tp.bill_id)}
                    </span>
                    <span className="font-bold text-emerald-700">
                      {formatMoney(Number(tp.amount_cents), currency)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* AI RECOMMENDATIONS */}
          {section === 'ai' && (
            <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-4">
              <h3 className="font-bold text-base">AI Operational Recommendations</h3>
              <p className="text-xs text-stone-600">
                Analyzes real database sales quantities, dish ratings, and customer reviews via the Gemini API. No synthetic trends are generated if credentials are missing.
              </p>
              <button
                type="button"
                disabled={aiLoading}
                onClick={() => void handleRunAiInsights()}
                className="px-5 py-2.5 rounded-xl bg-[#E55A3C] hover:bg-[#d34b2e] text-white font-bold text-xs flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-4 h-4" />
                {aiLoading ? 'Analyzing Real Data...' : 'Generate AI Insights from Database'}
              </button>
              {aiResult && (
                <div className="p-4 rounded-xl bg-[#FDF1ED] border border-[#F8D9CE] text-xs text-stone-800 whitespace-pre-wrap leading-relaxed">
                  {aiResult}
                </div>
              )}
            </div>
          )}

          {/* RESTAURANT SETTINGS & INTEGRATIONS */}
          {section === 'settings' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <form
                onSubmit={handleSaveRestaurant}
                className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-4"
              >
                <h3 className="font-bold text-base">Restaurant Information</h3>
                <div>
                  <label className="block text-xs font-semibold text-stone-600 mb-1">Restaurant Name</label>
                  <input
                    type="text"
                    required
                    value={restaurantForm.name}
                    onChange={(e) => setRestaurantForm({ ...restaurantForm, name: e.target.value })}
                    className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-stone-600 mb-1">Address</label>
                  <input
                    type="text"
                    required
                    value={restaurantForm.address}
                    onChange={(e) => setRestaurantForm({ ...restaurantForm, address: e.target.value })}
                    className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-stone-600 mb-1">Phone</label>
                    <input
                      type="text"
                      required
                      value={restaurantForm.phone}
                      onChange={(e) => setRestaurantForm({ ...restaurantForm, phone: e.target.value })}
                      className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-600 mb-1">Tax Rate (%)</label>
                    <input
                      type="number"
                      step="0.5"
                      min={0}
                      max={50}
                      value={restaurantForm.taxRatePct}
                      onChange={(e) => setRestaurantForm({ ...restaurantForm, taxRatePct: e.target.value })}
                      className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-xl bg-[#E55A3C] hover:bg-[#d34b2e] text-white font-bold text-xs cursor-pointer"
                >
                  Save Restaurant Settings
                </button>
              </form>

              <div className="bg-white rounded-2xl border border-[#EFE5DF] p-5 space-y-3">
                <h3 className="font-bold text-base">External Credentials Status</h3>
                <p className="text-xs text-stone-500">
                  Configure missing keys in <code className="bg-stone-100 px-1 rounded">server/.env</code>. Unconfigured gateways remain safely disabled.
                </p>
                {integrationsStatus && (
                  <div className="space-y-2.5 text-xs">
                    {[
                      { name: 'PhonePe Gateway', st: integrationsStatus.phonePe },
                      { name: 'UPI Merchant VPA', st: integrationsStatus.upi },
                      { name: 'Gemini AI Insights', st: integrationsStatus.aiRecommendations },
                    ].map((row) => (
                      <div
                        key={row.name}
                        className="p-3 rounded-xl bg-[#FAF5F2] border border-[#EFE5DF] flex items-center justify-between gap-2"
                      >
                        <div>
                          <div className="font-bold">{row.name}</div>
                          {!row.st.configured && (
                            <div className="text-[11px] text-stone-500 font-mono">
                              Missing: {row.st.missing.join(', ')}
                            </div>
                          )}
                        </div>
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                            row.st.configured
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {row.st.configured ? 'Configured' : 'Missing Credentials'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Edit Dish Modal */}
      {editingDish && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveDishEdit}
            className="w-full max-w-md bg-white rounded-2xl p-5 space-y-3 shadow-xl"
          >
            <h3 className="font-extrabold text-base">Edit Dish</h3>
            <input
              type="text"
              required
              value={editingDish.name}
              onChange={(e) => setEditingDish({ ...editingDish, name: e.target.value })}
              placeholder="Dish name"
              className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
            />
            <textarea
              rows={2}
              required
              value={editingDish.description}
              onChange={(e) => setEditingDish({ ...editingDish, description: e.target.value })}
              placeholder="Description"
              className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
            />
            <div className="grid grid-cols-3 gap-2">
              <select
                value={editingDish.categoryId}
                onChange={(e) => setEditingDish({ ...editingDish, categoryId: Number(e.target.value) })}
                className="rounded-xl border border-stone-300 px-2 py-2 text-xs"
              >
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <input
                type="number"
                required
                min={0}
                value={editingDish.priceRupees}
                onChange={(e) => setEditingDish({ ...editingDish, priceRupees: e.target.value })}
                placeholder="Price (₹)"
                className="rounded-xl border border-stone-300 px-2.5 py-2 text-xs"
              />
              <select
                value={editingDish.dietType}
                onChange={(e) =>
                  setEditingDish({ ...editingDish, dietType: e.target.value as 'VEG' | 'NON_VEG' })
                }
                className="rounded-xl border border-stone-300 px-2 py-2 text-xs"
              >
                <option value="VEG">VEG</option>
                <option value="NON_VEG">NON_VEG</option>
              </select>
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <input
                type="checkbox"
                checked={editingDish.isCombo}
                onChange={(e) => setEditingDish({ ...editingDish, isCombo: e.target.checked })}
              />
              Combo Item
            </label>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingDish(null)}
                className="flex-1 py-2 rounded-xl border border-stone-300 text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 py-2 rounded-xl bg-[#E55A3C] text-white text-xs font-bold cursor-pointer"
              >
                Save Changes
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Staff Modal */}
      {editingStaff && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveStaffEdit}
            className="w-full max-w-md bg-white rounded-2xl p-5 space-y-3 shadow-xl"
          >
            <h3 className="font-extrabold text-base">Edit Staff Details</h3>
            <input
              type="text"
              required
              value={editingStaff.fullName}
              onChange={(e) => setEditingStaff({ ...editingStaff, fullName: e.target.value })}
              placeholder="Full name"
              className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                required
                value={editingStaff.phone}
                onChange={(e) => setEditingStaff({ ...editingStaff, phone: e.target.value })}
                placeholder="Phone"
                className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
              />
              <select
                value={editingStaff.role}
                onChange={(e) =>
                  setEditingStaff({ ...editingStaff, role: e.target.value as 'CHEF' | 'WAITER' | 'MANAGER' })
                }
                className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
              >
                <option value="WAITER">WAITER</option>
                <option value="CHEF">CHEF</option>
                <option value="MANAGER">MANAGER</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                required
                value={editingStaff.shift}
                onChange={(e) => setEditingStaff({ ...editingStaff, shift: e.target.value })}
                placeholder="Shift (DAY/EVENING)"
                className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
              />
              <input
                type="text"
                value={editingStaff.specialty}
                onChange={(e) => setEditingStaff({ ...editingStaff, specialty: e.target.value })}
                placeholder="Specialty"
                className="rounded-xl border border-stone-300 px-3 py-2 text-xs"
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingStaff(null)}
                className="flex-1 py-2 rounded-xl border border-stone-300 text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 py-2 rounded-xl bg-[#E55A3C] text-white text-xs font-bold cursor-pointer"
              >
                Save Staff
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
