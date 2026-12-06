import { Navigate, Outlet, Route, Routes } from 'react-router-dom';

import { useAuth } from './auth';
import { Layout } from './components/Layout';
import { AuthPage } from './pages/AuthPage';
import { StoragePage } from './pages/StoragePage';
import { InventoryPage } from './pages/InventoryPage';
import { SupplyFormPage } from './pages/SupplyFormPage';

const SignInRoute = () => {
  const { isAuthenticated } = useAuth();
  if (isAuthenticated) return <Navigate to="/" replace />;
  return <AuthPage />;
};

const ProtectedRoute = () => {
  const { isAuthenticated, token } = useAuth();
  if (!isAuthenticated) return <Navigate to="/sign-in" replace />;
  // Remount protected screens when the session token changes so User A
  // view/filter/form state cannot leak into User B on the same browser.
  return <Outlet key={token} />;
};

const App = () => (
  <Routes>
    <Route path="/sign-in" element={<SignInRoute />} />
    <Route element={<ProtectedRoute />}>
      <Route element={<Layout />}>
        <Route path="/" element={<InventoryPage mode="primary" />} />
        <Route path="/backup" element={<InventoryPage mode="backup" />} />
        <Route
          path="/out-of-stock"
          element={<InventoryPage mode="outOfStock" />}
        />
        <Route path="/storage" element={<StoragePage />} />
        <Route path="/supplies/new" element={<SupplyFormPage />} />
        <Route path="/supplies/:supplyId/edit" element={<SupplyFormPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Route>
  </Routes>
);

export default App;
