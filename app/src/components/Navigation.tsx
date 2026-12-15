import { useState, useEffect, type ReactNode, type ComponentType } from 'react';
import { NavLink } from 'react-router-dom';
import { ChevronDown, LogOut, CreditCard, Coins, LayoutDashboard, Settings, Minus, Square, X } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Separator } from '@/components/ui/separator';
import { useAuth } from '@/context/AuthContext';
import { useApp } from '@/context/AppContext';
import { ROUTES } from '@/lib/routes';

interface NavigationProps {
  children: ReactNode;
}

interface NavItem {
  path: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
}

export function Navigation({ children }: NavigationProps) {
  const { user, logout } = useAuth();
  const { credits, sessionStatus } = useApp();
  const [isElectron, setIsElectron] = useState(false);

  useEffect(() => {
    setIsElectron(typeof (window as any).require !== 'undefined');
  }, []);

  const handleWindowControl = (action: 'minimize' | 'maximize' | 'close') => {
    if (typeof (window as any).require !== 'undefined') {
      const { ipcRenderer } = (window as any).require('electron');
      ipcRenderer.send(`window-${action}`);
    }
  };

  const navItems: NavItem[] = [
    { path: ROUTES.PROTECTED.DASHBOARD, label: 'Dashboard', icon: LayoutDashboard },
    { path: ROUTES.PROTECTED.WALLET, label: 'Credits', icon: Coins },
    { path: ROUTES.PROTECTED.SUBSCRIPTION, label: 'Plans', icon: CreditCard },
    { path: ROUTES.PROTECTED.SETTINGS, label: 'Settings', icon: Settings },
  ];

  const getNavLinkClass = ({ isActive }: { isActive: boolean }) =>
    `px-4 py-2 text-sm font-medium transition-all duration-200 rounded-lg flex items-center gap-1.5 ${
      isActive
        ? 'text-fg bg-glass/60 border border-line/10 shadow-lg shadow-black/10 font-semibold'
        : 'text-fg-3 hover:text-fg hover:bg-glass/60 border border-transparent hover:border-line/10'
    }`;

  const getInitials = (name?: string) => {
    if (!name) return 'U';
    return name
      .split(' ')
      .map(n => n[0])
      .join('')
      .toUpperCase()
      .slice(0, 2);
  };

  return (
    <div className="min-h-screen bg-transparent">
      <header className="h-16 border-b border-line/10 bg-glass/80 backdrop-blur-2xl sticky top-0 z-50 flex items-center pr-2 app-region-drag">
        <div className="h-full w-full max-w-[1600px] mx-auto px-6 flex items-center justify-between">
          <div className="flex items-center gap-3 app-region-no-drag">
            <NavLink to={ROUTES.PROTECTED.DASHBOARD} className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl overflow-hidden shadow-lg shadow-blue-500/20 hover:shadow-blue-500/30 transition-all duration-300 hover:scale-105">
                <img src="./logo.png" alt="Logo" className="w-full h-full object-cover" />
              </div>
              <div>
                <span className="text-lg font-bold text-fg tracking-tight">CALL ME</span>
                <p className="text-[10px] text-fg-4 -mt-0.5 tracking-wide">AI Streaming Platform</p>
              </div>
            </NavLink>
          </div>

          <nav className="flex items-center gap-1.5 app-region-no-drag">
            {navItems.map(({ path, label, icon: Icon }) => (
              <NavLink
                key={path}
                to={path}
                end={path === ROUTES.PROTECTED.DASHBOARD}
                className={getNavLinkClass}
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
              </NavLink>
            ))}
          </nav>

          <div className="flex items-center gap-4 app-region-no-drag">
            <div className={`flex items-center gap-2 px-4 py-2 rounded-xl border transition-all duration-200 ${
              sessionStatus === 'LIVE'
                ? 'bg-red-500/10 border-red-500/30'
                : 'bg-glass/60 border-line/10'
            }`}>
              <div className={`w-1.5 h-1.5 rounded-full ${sessionStatus === 'LIVE' ? 'bg-red-500 animate-pulse' : 'bg-fg-4'}`} />
              <span className={`text-[10px] font-bold uppercase tracking-wider ${sessionStatus === 'LIVE' ? 'text-red-500' : 'text-fg-4'}`}>
                {sessionStatus}
              </span>
            </div>
            <NavLink
              to={ROUTES.PROTECTED.WALLET}
              className={({ isActive }) =>
                `flex items-center gap-2 px-4 py-2 rounded-xl border transition-all duration-200 shadow-lg shadow-black/10 ${
                  isActive 
                    ? 'bg-blue-500/10 border-blue-500/30 hover:border-blue-500/50' 
                    : 'bg-glass/60 border-line/10 hover:border-line/15 hover:bg-glass/60'
                }`
              }
            >
              <Coins className="w-3.5 h-3.5 text-[#60a5fa]" />
              <span className="text-sm font-bold text-fg tracking-tight">{Math.round(credits).toLocaleString()}</span>
              <span className="px-2 py-0.5 text-[9px] font-bold text-blue-400 bg-blue-500/10 rounded-full tracking-wide border border-blue-500/20">CREDITS</span>
            </NavLink>
            <Separator orientation="vertical" className="h-6 bg-glass-2/[0.08]" />
            <div className="relative group">
              <button className="flex items-center gap-2 p-1 rounded-xl hover:bg-glass/60 transition-all duration-200">
                <Avatar className="w-8 h-8 ring-2 ring-line/10 ring-offset-2 ring-offset-transparent">
                  <AvatarFallback className="glass text-xs font-semibold text-fg">
                    {getInitials(user?.name)}
                  </AvatarFallback>
                </Avatar>
                <ChevronDown className="w-3.5 h-3.5 text-fg-4" />
              </button>
              <div className="absolute right-0 top-full mt-3 w-56 bg-glass/60 border border-line/10 rounded-xl shadow-2xl shadow-black/50 py-2 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 backdrop-blur-xl">
                <div className="px-5 py-4 border-b border-line/10">
                  <p className="text-sm font-semibold text-fg">{user?.name || 'User'}</p>
                  <p className="text-xs text-fg-4 mt-0.5">{user?.email || 'user@example.com'}</p>
                </div>
                <button
                  onClick={logout}
                  className="w-full px-5 py-3 text-sm text-left text-fg-3 hover:text-fg hover:bg-glass-2/[0.08] flex items-center gap-3 transition-colors duration-150"
                >
                  <LogOut className="w-4 h-4" />
                  Sign out
                </button>
              </div>
            </div>
          </div>
        </div>

        {isElectron && (
          <div className="flex items-center self-stretch ml-4 app-region-no-drag">
            <button
              title="Minimize"
              aria-label="Minimize"
              onClick={() => handleWindowControl('minimize')}
              className="p-3 text-fg-4 hover:text-fg hover:bg-glass/60 transition-colors focus:outline-none"
            >
              <Minus className="w-4 h-4" />
            </button>
            <button
              title="Maximize"
              aria-label="Maximize"
              onClick={() => handleWindowControl('maximize')}
              className="p-3 text-fg-4 hover:text-fg hover:bg-glass/60 transition-colors focus:outline-none"
            >
              <Square className="w-3.5 h-3.5" />
            </button>
            <button
              title="Close"
              aria-label="Close"
              onClick={() => handleWindowControl('close')}
              className="p-3 text-fg-4 hover:text-white hover:bg-red-500 transition-colors focus:outline-none rounded-tr-lg"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
      </header>

      <main className="max-w-[1600px] mx-auto px-6 py-8">
        {children}
      </main>
    </div>
  );
}
