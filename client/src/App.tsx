import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, RequireRole } from './context/AuthContext';
import { LandingPage } from './pages/LandingPage';
import { StaffLoginPage } from './pages/StaffLoginPage';
import { CustomerApp } from './pages/customer/CustomerApp';
import { ChefDashboard } from './pages/chef/ChefDashboard';
import { WaiterDashboard } from './pages/waiter/WaiterDashboard';
import { ManagerDashboard } from './pages/manager/ManagerDashboard';

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/login" element={<StaffLoginPage />} />
          <Route path="/customer" element={<CustomerApp />} />
          <Route
            path="/chef"
            element={
              <RequireRole allowed={['CHEF']}>
                <ChefDashboard />
              </RequireRole>
            }
          />
          <Route
            path="/waiter"
            element={
              <RequireRole allowed={['WAITER']}>
                <WaiterDashboard />
              </RequireRole>
            }
          />
          <Route
            path="/manager"
            element={
              <RequireRole allowed={['MANAGER']}>
                <ManagerDashboard />
              </RequireRole>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}

export default App;
