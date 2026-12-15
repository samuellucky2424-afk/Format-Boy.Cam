import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Loader2, RefreshCw, Rocket } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/context/AuthContext';
import { CURRENT_VERSION } from '@/lib/app-version';
import {
  checkForDesktopUpdates,
  getDesktopUpdateState,
  installDesktopUpdate,
  subscribeToDesktopUpdateState,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
} from '@/lib/desktop-updater';
import { toast } from 'sonner';

const INITIAL_UPDATE_STATE: DesktopUpdateState = {
  status: 'idle',
  currentVersion: CURRENT_VERSION,
  latestVersion: null,
  progress: 0,
  message: 'Checking desktop updater availability...',
  checkedAt: null,
  downloadUrl: null,
  downloadedFilePath: null,
  downloadedFileName: null,
  artifactType: null,
  notes: null,
  error: null,
  isElectron: false,
  isPackaged: false,
  canAutoInstall: false,
};

function getUpdateButtonLabel(status: DesktopUpdateStatus): string {
  switch (status) {
    case 'checking':
      return 'Checking...';
    case 'downloading':
      return 'Downloading...';
    case 'installing':
      return 'Installing...';
    case 'downloaded':
      return 'Restart to Install';
    default:
      return 'Check for Updates';
  }
}

function Settings() {
  const { user, logout } = useAuth();
  const [name, setName] = useState(user?.name || '');
  const [email, setEmail] = useState(user?.email || '');
  const [isSaving, setIsSaving] = useState(false);
  const [updateState, setUpdateState] = useState<DesktopUpdateState>(INITIAL_UPDATE_STATE);
  const previousUpdateStatusRef = useRef<DesktopUpdateStatus | null>(null);

  useEffect(() => {
    let isMounted = true;

    void getDesktopUpdateState().then((state) => {
      if (isMounted) {
        setUpdateState(state);
      }
    });

    const unsubscribe = subscribeToDesktopUpdateState((state) => {
      if (isMounted) {
        setUpdateState(state);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const previousStatus = previousUpdateStatusRef.current;

    if (previousStatus === updateState.status) {
      return;
    }

    if (previousStatus === 'checking' && updateState.status === 'up-to-date') {
      toast.success(updateState.message);
    } else if (updateState.status === 'downloaded') {
      toast.success(updateState.message);
    } else if (updateState.status === 'installing') {
      toast.message('Installing the latest desktop update and restarting...');
    } else if (updateState.status === 'error' && updateState.error) {
      toast.error(updateState.error);
    }

    previousUpdateStatusRef.current = updateState.status;
  }, [updateState.error, updateState.message, updateState.status]);

  const handleSaveProfile = async () => {
    setIsSaving(true);
    await new Promise(resolve => setTimeout(resolve, 1000));
    toast.success('Profile updated successfully');
    setIsSaving(false);
  };

  const handleCheckForUpdates = async () => {
    try {
      if (updateState.status === 'downloaded') {
        await installDesktopUpdate();
        return;
      }

      await checkForDesktopUpdates();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to complete desktop update.';
      toast.error(message);
    }
  };

  const isUpdaterBusy =
    updateState.status === 'checking' ||
    updateState.status === 'downloading' ||
    updateState.status === 'installing';

  const checkedAtLabel = updateState.checkedAt
    ? new Date(updateState.checkedAt).toLocaleString()
    : 'Not checked yet';
  const releaseNotes = updateState.notes
    ?.split(/\r?\n/)
    .filter((line) => !/\bsha-?256\b/i.test(line))
    .join('\n')
    .trim();

  return (
    <div className="max-w-3xl">
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-fg mb-2 tracking-tight">Settings</h1>
        <p className="text-sm text-fg-3">Manage your account settings and preferences</p>
      </div>

      <div className="space-y-6">
        <Card className="glass border-line/10 overflow-hidden rounded-2xl shadow-2xl shadow-black/20">
          <CardHeader className="border-b border-line/10">
            <CardTitle className="text-lg font-semibold text-fg tracking-tight">Desktop Updates</CardTitle>
            <CardDescription className="text-xs text-fg-4">Keep CALL ME current without re-downloading the installer manually</CardDescription>
          </CardHeader>
          <CardContent className="p-6 space-y-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  {updateState.status === 'downloaded' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : updateState.status === 'installing' ? (
                    <Rocket className="w-4 h-4 text-blue-400" />
                  ) : (
                    <RefreshCw className={`w-4 h-4 ${isUpdaterBusy ? 'text-blue-400 animate-spin' : 'text-fg-4'}`} />
                  )}
                  <p className="text-sm font-medium text-fg">Update Status</p>
                </div>
                <p className="text-sm text-fg-2">{updateState.message}</p>
                <p className="text-xs text-fg-4">Last checked: {checkedAtLabel}</p>
              </div>
              <Button
                onClick={handleCheckForUpdates}
                disabled={!updateState.isElectron || isUpdaterBusy}
                className="sm:min-w-[190px] btn-white font-medium"
              >
                {isUpdaterBusy ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : updateState.status === 'downloaded' ? (
                  <Rocket className="w-4 h-4 mr-2" />
                ) : (
                  <Download className="w-4 h-4 mr-2" />
                )}
                {getUpdateButtonLabel(updateState.status)}
              </Button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="rounded-xl border border-line/10 bg-glass/60 p-4">
                <p className="text-xs uppercase tracking-[0.16em] text-fg-4 mb-2">Current Version</p>
                <p className="text-lg font-semibold text-fg">{updateState.currentVersion}</p>
              </div>
              <div className="rounded-xl border border-line/10 bg-glass/60 p-4">
                <p className="text-xs uppercase tracking-[0.16em] text-fg-4 mb-2">Latest Version</p>
                <p className="text-lg font-semibold text-fg">{updateState.latestVersion || 'Unknown'}</p>
              </div>
              <div className="rounded-xl border border-line/10 bg-glass/60 p-4">
                <p className="text-xs uppercase tracking-[0.16em] text-fg-4 mb-2">Install Mode</p>
                <p className="text-lg font-semibold text-fg">
                  {updateState.canAutoInstall ? 'Automatic' : updateState.isElectron ? 'Download Only' : 'Browser'}
                </p>
              </div>
            </div>

            {(updateState.status === 'downloading' || updateState.status === 'installing' || updateState.status === 'downloaded') && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-fg-4">
                  <span>Update progress</span>
                  <span>{Math.max(0, Math.min(100, updateState.progress))}%</span>
                </div>
                <div className="h-2 rounded-full bg-glass/60 border border-line/10 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-blue-600 to-blue-400 transition-all duration-300"
                    style={{ width: `${Math.max(4, Math.min(100, updateState.progress || 0))}%` }}
                  />
                </div>
              </div>
            )}

            {updateState.downloadedFileName && (
              <p className="text-xs text-fg-4">
                Downloaded package: <span className="text-fg-2">{updateState.downloadedFileName}</span>
              </p>
            )}

            {releaseNotes && (
              <div className="rounded-xl border border-line/10 bg-glass/60 p-4">
                <p className="text-xs uppercase tracking-[0.16em] text-fg-4 mb-2">Release Notes</p>
                <p className="text-sm text-fg-2 whitespace-pre-wrap">{releaseNotes}</p>
              </div>
            )}

            {!updateState.isElectron && (
              <p className="text-xs text-fg-4">
                Open the Electron desktop app to check for updates, download new builds, and restart automatically.
              </p>
            )}

            {updateState.isElectron && !updateState.isPackaged && (
              <p className="text-xs text-fg-4">
                You&apos;re running the desktop app in development mode. Update checks work here, but automatic install is only enabled in packaged Windows builds.
              </p>
            )}

          </CardContent>
        </Card>

        <Card className="glass border-line/10 overflow-hidden rounded-2xl shadow-2xl shadow-black/20">
          <CardHeader className="border-b border-line/10">
            <CardTitle className="text-lg font-semibold text-fg tracking-tight">Profile Information</CardTitle>
            <CardDescription className="text-xs text-fg-4">Update your account details</CardDescription>
          </CardHeader>
          <CardContent className="p-6 space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="name" className="text-sm font-medium text-fg-3">Full Name</Label>
                <Input
                  id="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="h-11 bg-glass/60 border-line/10 text-fg focus:border-blue-500/50 focus:ring-2 focus:ring-blue-500/20"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="email" className="text-sm font-medium text-fg-3">Email Address</Label>
                <Input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="h-11 bg-glass/60 border-line/10 text-fg focus:border-blue-500/50 focus:ring-2 focus:ring-blue-500/20"
                />
              </div>
            </div>
            <Button 
              onClick={handleSaveProfile}
              disabled={isSaving}
              className="btn-white font-medium"
            >
              {isSaving ? 'Saving...' : 'Save Changes'}
            </Button>
          </CardContent>
        </Card>

        <Card className="glass border-line/10 overflow-hidden rounded-2xl shadow-2xl shadow-black/20">
          <CardHeader className="border-b border-line/10">
            <CardTitle className="text-lg font-semibold text-fg tracking-tight">Notifications</CardTitle>
            <CardDescription className="text-xs text-fg-4">Configure your notification preferences</CardDescription>
          </CardHeader>
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium text-fg">Email Notifications</Label>
                <p className="text-xs text-fg-4">Receive email updates about your account</p>
              </div>
              <Switch defaultChecked />
            </div>
            <Separator className="bg-glass-2/[0.08]" />
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium text-fg">Low Credit Alerts</Label>
                <p className="text-xs text-fg-4">Get notified when your credits are low</p>
              </div>
              <Switch defaultChecked />
            </div>
            <Separator className="bg-glass-2/[0.08]" />
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium text-fg">Marketing Emails</Label>
                <p className="text-xs text-fg-4">Receive updates about new features and offers</p>
              </div>
              <Switch />
            </div>
          </CardContent>
        </Card>

        <Card className="glass border-line/10 overflow-hidden rounded-2xl shadow-2xl shadow-black/20">
          <CardHeader className="border-b border-line/10">
            <CardTitle className="text-lg font-semibold text-fg tracking-tight">Danger Zone</CardTitle>
            <CardDescription className="text-xs text-fg-4">Irreversible actions</CardDescription>
          </CardHeader>
          <CardContent className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium text-fg">Sign Out</Label>
                <p className="text-xs text-fg-4">Sign out of your account on this device</p>
              </div>
              <Button 
                onClick={logout}
                variant="outline"
                className="border-line/10 text-fg-3 hover:text-fg hover:bg-glass-2/[0.08]"
              >
                Sign Out
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default Settings;
