import { Link } from 'react-router-dom';
import { QrCode, ChefHat, BellRing, BarChart3, ShieldCheck, ArrowRight } from 'lucide-react';
import { useAuth, roleHomePath } from '../context/AuthContext';

export function LandingPage() {
  const { user } = useAuth();

  const portals = [
    {
      title: 'Customer Table App',
      subtitle: 'Mobile-first QR scan, Waiter OTP gate, menu, cart, live tracker & billing',
      to: '/customer',
      icon: QrCode,
      badge: 'Mobile-First',
      accent: 'from-amber-500 to-orange-600',
    },
    {
      title: 'Chef Kitchen (KDS)',
      subtitle: 'Incoming tickets, category & priority filters, prep instructions, live transitions',
      to: '/chef',
      icon: ChefHat,
      badge: 'Mobile KDS',
      accent: 'from-rose-500 to-red-600',
    },
    {
      title: 'Waiter Floor App',
      subtitle: 'Verify guests & generate OTP, table statuses, food-ready pickup & cash billing',
      to: '/waiter',
      icon: BellRing,
      badge: 'Mobile Floor',
      accent: 'from-emerald-500 to-teal-600',
    },
    {
      title: 'Manager Suite',
      subtitle: 'Revenue & P&L charts, menu & image upload, staff RBAC, offers, QR generator & AI',
      to: '/manager',
      icon: BarChart3,
      badge: 'Desktop Suite',
      accent: 'from-indigo-500 to-slate-800',
    },
  ];

  return (
    <div className="min-h-screen bg-gradient-to-b from-stone-950 via-stone-900 to-stone-950 text-white">
      <header className="max-w-6xl mx-auto px-4 sm:px-6 py-6 flex items-center justify-between border-b border-stone-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-500 text-stone-950 font-black flex items-center justify-center text-lg">
            R
          </div>
          <div>
            <h1 className="font-bold text-lg tracking-tight">RES — Restaurant Management System</h1>
            <p className="text-xs text-stone-400">Saffron &amp; Ember Kitchen • Unified Real-Time Platform</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {user ? (
            <Link
              to={roleHomePath(user.role)}
              className="px-4 py-2 rounded-xl bg-amber-500 text-stone-950 text-sm font-semibold hover:bg-amber-400 transition"
            >
              Open {user.role} Dashboard
            </Link>
          ) : (
            <Link
              to="/login"
              className="px-4 py-2 rounded-xl bg-stone-800 border border-stone-700 text-sm font-semibold hover:bg-stone-700 transition"
            >
              Staff Login
            </Link>
          )}
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-12">
        <div className="max-w-2xl">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-semibold">
            <ShieldCheck className="w-3.5 h-3.5" />
            Real-Time SQLite + Socket.IO + Role-Based Security
          </span>
          <h2 className="mt-4 text-3xl sm:text-4xl font-extrabold tracking-tight">
            Four Synchronized Interfaces. One Source of Truth.
          </h2>
          <p className="mt-3 text-stone-300 text-sm sm:text-base leading-relaxed">
            Every customer scan, waiter OTP verification, kitchen preparation update, table status change, and bill settlement persists transactionally and syncs live across devices.
          </p>
        </div>

        <div className="mt-10 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          {portals.map((p) => {
            const Icon = p.icon;
            return (
              <Link
                key={p.to}
                to={p.to}
                className="group rounded-2xl bg-stone-900 border border-stone-800 hover:border-amber-500/50 p-5 flex flex-col justify-between transition shadow-lg"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <div className={`w-11 h-11 rounded-xl bg-gradient-to-br ${p.accent} flex items-center justify-center text-white shadow`}>
                      <Icon className="w-5 h-5" />
                    </div>
                    <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-stone-800 text-stone-300">
                      {p.badge}
                    </span>
                  </div>
                  <h3 className="mt-4 font-bold text-lg text-white group-hover:text-amber-400 transition">
                    {p.title}
                  </h3>
                  <p className="mt-1.5 text-xs text-stone-400 leading-relaxed">{p.subtitle}</p>
                </div>
                <div className="mt-5 flex items-center gap-1.5 text-xs font-semibold text-amber-400">
                  Launch Interface
                  <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition" />
                </div>
              </Link>
            );
          })}
        </div>

        <div className="mt-10 rounded-2xl bg-stone-900/80 border border-stone-800 p-5">
          <h3 className="text-sm font-bold text-stone-200">Seeded Staff Accounts (Password: <code className="text-amber-300">Password123!</code>)</h3>
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-stone-950 border border-stone-800">
              <div className="font-semibold text-indigo-300">Manager</div>
              <div className="font-mono text-stone-300 mt-0.5">manager@res.local</div>
            </div>
            <div className="p-3 rounded-xl bg-stone-950 border border-stone-800">
              <div className="font-semibold text-rose-300">Chef</div>
              <div className="font-mono text-stone-300 mt-0.5">chef@res.local</div>
            </div>
            <div className="p-3 rounded-xl bg-stone-950 border border-stone-800">
              <div className="font-semibold text-emerald-300">Waiter</div>
              <div className="font-mono text-stone-300 mt-0.5">waiter@res.local</div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
