import { createBrowserRouter } from 'react-router-dom';
import RootLayout from './components/RootLayout';
import { NotFoundPage, RouteErrorPage } from './components/RouteErrorPage';
import ConverterPage from './pages/ConverterPage';
import DownloadPage from './pages/DownloadPage';

const router = createBrowserRouter([
  {
    path: '/',
    element: <RootLayout />,
    errorElement: <RouteErrorPage />,
    children: [
      { path: 'download', element: <DownloadPage /> },
      {
        index: true,
        element: <ConverterPage />,
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);

export default router;
