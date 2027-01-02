import React, { useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Navbar from './Navbar';
import { isTrackableRoute, startHumanVisitTracking } from '../utils/logVisit';

const RootLayout: React.FC = () => {
  const { pathname } = useLocation();
  const trackable = isTrackableRoute(pathname);

  // Track verified human visits and live presence only on real app routes (never 404 probes).
  useEffect(() => {
    if (!trackable) return;
    return startHumanVisitTracking();
  }, [trackable]);

  return (
    <>
      <div className="app-backdrop" aria-hidden="true" />
      <Navbar />
      <main className="px-3 sm:px-6 pb-12 sm:pb-16">
        <Outlet />
      </main>
    </>
  );
};

export default RootLayout;
