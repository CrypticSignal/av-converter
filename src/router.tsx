import { lazy, Suspense } from 'react';
import { createBrowserRouter } from 'react-router-dom';
import RootLayout from './components/RootLayout';
import { NotFoundPage, RouteErrorPage } from './components/RouteErrorPage';
import ConverterPage from './pages/ConverterPage';

const DownloadPage = lazy(() => import('./pages/DownloadPage'));

const RouteLoadingFallback = () => (
  <div className="mx-auto max-w-xl py-12 text-center text-xs text-fg-secondary">
    Loading…
  </div>
);

const router = createBrowserRouter([
  {
    path: '/',
    element: <RootLayout />,
    errorElement: <RouteErrorPage />,
    children: [
      {
        path: 'download',
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <DownloadPage />
          </Suspense>
        ),
      },
      {
        index: true,
        element: <ConverterPage />,
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);

export default router;
