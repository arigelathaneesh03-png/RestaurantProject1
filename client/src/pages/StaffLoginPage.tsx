import React, { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Lock, Mail, ArrowLeft, AlertCircle } from 'lucide-react';
import { useAuth, roleHomePath } from '../context/AuthContext';

export function StaffLoginPage() {
  const { user: currentUser, login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const searchNext = new URLSearchParams(location.search).get('next') ?? undefined;
  const from = (location.state as { from?: string } | null)?.from ?? searchNext;

  const requestedDashboard = from?.startsWith('/chef')
    ? { role: 'CHEF', label: 'Chef Kitchen (KDS)', badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-500/30' }
    : from?.startsWith('/waiter')
      ? { role: 'WAITER', label: 'Waiter Floor App', badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' }
      : from?.startsWith('/manager')
        ? { role: 'MANAGER', label: 'Manager Suite', badgeClass: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' }
        : null;

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const user = await login(email, password);
      const target = from && from.startsWith(roleHomePath(user.role)) ? from : roleHomePath(user.role);
      navigate(target, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setSubmitting(false);
    }
  };

  const quickFill = (demoEmail: string) => {
    setEmail(demoEmail);
    setPassword('Password123!');
  };

  return (
    <div className="min-h-screen bg-stone-950 text-white flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md bg-stone-900 border border-stone-800 rounded-2xl p-6 shadow-xl">
        <Link to="/" className="inline-flex items-center gap-1.5 text-xs text-stone-400 hover:text-white mb-4">
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Portal
        </Link>

        <h1 className="text-2xl font-bold">
          {requestedDashboard ? `Sign In for ${requestedDashboard.label}` : 'Staff Sign In'}
        </h1>
        <p className="text-xs text-stone-400 mt-1">
          Role-verified access for Chef, Waiter, and Manager dashboards.
        </p>

        {requestedDashboard && (
          <div className={`mt-3 inline-flex items-center gap-2 px-3 py-1 rounded-full border text-xs font-semibold ${requestedDashboard.badgeClass}`}>
            Required Role: {requestedDashboard.role}
          </div>
        )}

        {currentUser && (
          <div className="mt-4 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-2">
            <span>
              Signed in as <strong>{currentUser.fullName}</strong> ({currentUser.role})
            </span>
            <Link
              to={roleHomePath(currentUser.role)}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-amber-500 text-stone-950 font-bold hover:bg-amber-400"
            >
              Open Dashboard
            </Link>
          </div>
        )}

        {error && (
          <div className="mt-4 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label className="block text-xs font-medium text-stone-300 mb-1">Staff Email</label>
            <div className="relative">
              <Mail className="w-4 h-4 text-stone-500 absolute left-3 top-3" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="chef@res.local"
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-stone-950 border border-stone-700 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-stone-300 mb-1">Password</label>
            <div className="relative">
              <Lock className="w-4 h-4 text-stone-500 absolute left-3 top-3" />
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-stone-950 border border-stone-700 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-stone-950 font-bold text-sm transition disabled:opacity-50 cursor-pointer"
          >
            {submitting ? 'Authenticating...' : 'Sign In'}
          </button>
        </form>

        <div className="mt-6 pt-4 border-t border-stone-800">
          <p className="text-[11px] text-stone-400 mb-2">Quick-fill demo credentials:</p>
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => quickFill('chef@res.local')}
              className="py-1.5 px-2 rounded-lg bg-stone-800 hover:bg-stone-700 text-xs font-medium text-rose-300 cursor-pointer"
            >
              Chef
            </button>
            <button
              type="button"
              onClick={() => quickFill('waiter@res.local')}
              className="py-1.5 px-2 rounded-lg bg-stone-800 hover:bg-stone-700 text-xs font-medium text-emerald-300 cursor-pointer"
            >
              Waiter
            </button>
            <button
              type="button"
              onClick={() => quickFill('manager@res.local')}
              className="py-1.5 px-2 rounded-lg bg-stone-800 hover:bg-stone-700 text-xs font-medium text-indigo-300 cursor-pointer"
            >
              Manager
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
