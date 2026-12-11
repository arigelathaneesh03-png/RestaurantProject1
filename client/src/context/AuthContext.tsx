import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { apiFetch } from '../api/client';

export type StaffRole = 'CHEF' | 'WAITER' | 'MANAGER';

export interface StaffUser {
  id: number;
  email: string;
  role: StaffRole;
  fullName: string;
  restaurantId: number;
  restaurantName: string;
  currency: string;
  taxRate: number;
}

interface AuthContextValue {
  user: StaffUser | null;
  token: string | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<StaffUser>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const STAFF_TOKEN_KEY = 'res_staff_token_local';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<StaffUser | null>(null);
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(STAFF_TOKEN_KEY));
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const savedToken = localStorage.getItem(STAFF_TOKEN_KEY);
      const data = await apiFetch<{
        user: {
          userId: number;
          email: string;
          role: StaffRole;
          fullName: string;
          restaurantId: number;
        };
        restaurant: {
          id: number;
          name: string;
          currency: string;
          tax_rate: number;
        };
      }>('/api/auth/me', { staffToken: savedToken });

      setUser({
        id: data.user.userId,
        email: data.user.email,
        role: data.user.role,
        fullName: data.user.fullName,
        restaurantId: data.user.restaurantId,
        restaurantName: data.restaurant.name,
        currency: data.restaurant.currency,
        taxRate: data.restaurant.tax_rate,
      });
    } catch {
      setUser(null);
      setToken(null);
      localStorage.removeItem(STAFF_TOKEN_KEY);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = async (email: string, password: string): Promise<StaffUser> => {
    const data = await apiFetch<{ token: string; user: StaffUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    localStorage.setItem(STAFF_TOKEN_KEY, data.token);
    setToken(data.token);
    setUser(data.user);
    return data.user;
  };

  const logout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', staffToken: token });
    } finally {
      localStorage.removeItem(STAFF_TOKEN_KEY);
      setToken(null);
      setUser(null);
    }
  };

  return (
    <AuthContext.Provider value={{ user, token, loading, login, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export function roleHomePath(role: StaffRole): string {
  switch (role) {
    case 'CHEF':
      return '/chef';
    case 'WAITER':
      return '/waiter';
    case 'MANAGER':
      return '/manager';
  }
}

export function RequireRole({
  allowed,
  children,
}: {
  allowed: StaffRole[];
  children: React.ReactNode;
}) {
  const { user, loading, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-stone-50">
        <div className="animate-pulse text-stone-600 font-medium">Verifying staff session...</div>
      </div>
    );
  }

  if (!user) {
    const nextUrl = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    return <Navigate to={nextUrl} state={{ from: location.pathname + location.search }} replace />;
  }

  if (!allowed.includes(user.role)) {
    const handleSwitchAccount = async () => {
      await logout();
      const targetPath = location.pathname + location.search;
      navigate(`/login?next=${encodeURIComponent(targetPath)}`, {
        state: { from: targetPath },
        replace: true,
      });
    };

    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-stone-50 p-6 text-center">
        <div className="max-w-md bg-white border border-red-200 rounded-2xl p-6 shadow-sm">
          <h2 className="text-lg font-bold text-red-700">Unauthorized Dashboard Access</h2>
          <p className="text-sm text-stone-600 mt-2">
            Your account role (<span className="font-semibold">{user.role}</span>) does not have permission to access{' '}
            <code className="bg-stone-100 px-1.5 py-0.5 rounded">{location.pathname}</code>.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <Link
              to={roleHomePath(user.role)}
              className="inline-block px-4 py-2 rounded-xl bg-amber-600 text-white text-sm font-semibold hover:bg-amber-700"
            >
              Return to My Dashboard
            </Link>
            <button
              type="button"
              onClick={() => void handleSwitchAccount()}
              className="inline-block px-4 py-2 rounded-xl bg-stone-200 text-stone-800 text-sm font-semibold hover:bg-stone-300 cursor-pointer"
            >
              Switch Account
            </button>
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
