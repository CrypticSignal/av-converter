import gitHubLogo from "../images/GitHub-Mark-Light-32px.png";
import { NavLink } from 'react-router-dom';

const linkClass =
  "px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-colors border border-transparent "
  + "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-bright";
const idleClass = "text-fg-secondary hover:text-fg hover:bg-surface-elevated";

const Navbar = () => {
  return (
    <nav className="sticky top-0 z-20 border-b border-edge bg-ink/90 backdrop-blur-md">
      <div className="max-w-3xl mx-auto flex h-13 items-center justify-between px-3 sm:px-6">
        <NavLink
          to="/"
          className="flex items-center gap-2.5 font-semibold tracking-tight text-fg hover:text-white transition-colors rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-bright"
        >
          <span className="grid place-items-center h-7 w-7 rounded-lg bg-accent/12 border border-accent-bright/40">
            <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-accent-bright" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
              <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />
            </svg>
          </span>
          <span className="text-sm font-semibold tracking-tight">AV Converter</span>
        </NavLink>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-[9px] bg-surface-recessed border border-edge p-0.5">
            <NavLink
              to="/"
              end
              className={({ isActive }) =>
                `${linkClass} ${isActive ? "bg-accent/12 text-fg border-accent-bright/40" : idleClass}`
              }
            >
              Converter
            </NavLink>
            <a href="/game" className={`${linkClass} ${idleClass}`}>Game</a>
          </div>
          <a
            href="https://github.com/CrypticSignal/av-converter"
            target="_blank"
            rel="noreferrer"
            aria-label="GitHub repository"
            className="grid place-items-center h-8 w-8 rounded-lg border border-transparent text-fg-secondary hover:border-edge-hover hover:bg-surface-elevated transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-bright"
          >
            <img src={gitHubLogo} alt="" className="block h-4.5 w-4.5 opacity-85 hover:opacity-100 transition-opacity" />
          </a>
        </div>
      </div>
    </nav>
  );
};

export default Navbar;
