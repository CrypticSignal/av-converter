import { useEffect } from 'react';
import { isRouteErrorResponse, Link, useRouteError } from 'react-router-dom';
import Navbar from './Navbar';
import { BUTTON_CLASSES } from './ui/Button';

/** Styled 404 page rendered inside RootLayout for unmatched paths. */
export const NotFoundPage = () => {
  useEffect(() => {
    document.title = 'Page not found — AV Converter';
  }, []);

  return (
    <div className="mx-auto max-w-xl py-14 sm:py-20">
      <div className="glass-card float-in rounded-2xl p-6 sm:p-8 text-left">
        <p className="font-mono text-xs font-semibold uppercase tracking-wider text-accent-bright">
          404
        </p>
        <h1 className="mt-2 text-xl sm:text-2xl font-semibold tracking-tight text-fg">
          Page not found
        </h1>
        <p className="mt-2 text-xs sm:text-sm leading-relaxed text-fg-secondary">
          The page you&apos;re looking for doesn&apos;t exist or may have moved.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-2.5">
          <Link to="/" className={`${BUTTON_CLASSES.primary} h-9 px-4 text-xs sm:text-sm`}>
            Back to Converter
          </Link>
        </div>
      </div>
    </div>
  );
};

/** Route-level error boundary matching the app's dark carbon theme. */
export const RouteErrorPage = () => {
  const error = useRouteError();
  const isNotFound = isRouteErrorResponse(error) && error.status === 404;
  const code = isRouteErrorResponse(error) ? String(error.status) : 'Error';
  const title = isNotFound ? 'Page not found' : 'Something went wrong';
  const detail = isRouteErrorResponse(error)
    ? (error.statusText || 'The requested page could not be loaded.')
    : error instanceof Error
      ? error.message
      : 'An unexpected error occurred.';

  useEffect(() => {
    document.title = `${title} — AV Converter`;
  }, [title]);

  return (
    <>
      <div className="app-backdrop" aria-hidden="true" />
      <Navbar />
      <main className="px-3 sm:px-6 pb-12 sm:pb-16">
        <div className="mx-auto max-w-xl py-14 sm:py-20">
          <div className="glass-card float-in rounded-2xl p-6 sm:p-8 text-left">
            <p className="font-mono text-xs font-semibold uppercase tracking-wider text-accent-bright">
              {code}
            </p>
            <h1 className="mt-2 text-xl sm:text-2xl font-semibold tracking-tight text-fg">
              {title}
            </h1>
            <p className="mt-2 text-xs sm:text-sm leading-relaxed text-fg-secondary break-words">
              {detail}
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-2.5">
              <Link to="/" className={`${BUTTON_CLASSES.primary} h-9 px-4 text-xs sm:text-sm`}>
                Back to Converter
              </Link>
              {!isNotFound && (
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className={`${BUTTON_CLASSES.outline} h-9 px-4 text-xs sm:text-sm`}
                >
                  Reload page
                </button>
              )}
            </div>
          </div>
        </div>
      </main>
    </>
  );
};
