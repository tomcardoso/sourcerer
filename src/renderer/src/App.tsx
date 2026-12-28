import { useEffect, useState } from 'react';
import './App.css';
import Setup from './screens/Setup';
import Unlock from './screens/Unlock';
import AppShell from './shell/AppShell';
import ScreenshotPickerModal from './contacts/ScreenshotPickerModal';
import Button from './shell/Button';
import Modal from './shell/Modal';
import DiagnosticsModal from './shell/DiagnosticsModal';
import type { ExtensionAccessRequest } from '@shared/types';

type AppScreen = 'loading' | 'setup' | 'locked' | 'unlocked';

export default function App() {
  const [screen, setScreen] = useState<AppScreen>('loading');
  const [accessRequest, setAccessRequest] = useState<ExtensionAccessRequest | null>(null);
  const [pendingScreenshotTempId, setPendingScreenshotTempId] = useState<string | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  useEffect(() => {
    window.sourcerer.checkFirstLaunch().then(({ isFirstLaunch }) => {
      setScreen(isFirstLaunch ? 'setup' : 'locked');
    });

    const removeLocked = window.sourcerer.onLocked(() => setScreen('locked'));
    const removeAccess = window.sourcerer.onExtensionAccessRequest(setAccessRequest);
    const removeAccessClosed = window.sourcerer.onExtensionAccessRequestClosed((id) =>
      setAccessRequest((current) => (current?.id === id ? null : current)),
    );
    const removeScreenshot = window.sourcerer.onScreenshotReceived((tempId) =>
      setPendingScreenshotTempId(tempId),
    );
    // Help > Export Diagnostics Report… works on every screen, locked or not.
    const removeDiagnostics = window.sourcerer.onOpenDiagnostics(() => setShowDiagnostics(true));
    // Chosen from the menu while no window was open (macOS): this window was opened for it.
    window.sourcerer.takePendingDiagnostics().then((pending) => { if (pending) setShowDiagnostics(true); });
    return () => {
      removeLocked();
      removeAccess();
      removeAccessClosed();
      removeScreenshot();
      removeDiagnostics();
    };
  }, []);

  async function handleApprove(request: ExtensionAccessRequest) {
    await window.sourcerer.approveExtension(request.id);
    setAccessRequest(null);
  }

  async function handleDeny(request: ExtensionAccessRequest) {
    await window.sourcerer.denyExtension(request.id);
    setAccessRequest(null);
  }

  const extensionModal = accessRequest ? (
    <Modal title="Browser extension requesting access" onDismiss={() => handleDeny(accessRequest)}>
      {accessRequest.code ? (
        <>
          <p className="form-description">
            Approve only if the extension shows this same code. If its window has closed, click
            the extension’s icon to see the code again.
          </p>
          <div className="extension-code">
            {accessRequest.code.slice(0, 3)} {accessRequest.code.slice(3)}
          </div>
        </>
      ) : (
        <p className="form-description">
          The Sourcerer browser extension wants to connect to this app. Approve only if you just
          clicked Connect to Sourcerer in the extension. This version of the extension can’t show
          a matching code.
        </p>
      )}
      <div className="form-actions">
        <Button variant="secondary" onClick={() => handleDeny(accessRequest)}>
          Deny
        </Button>
        <Button variant="primary" onClick={() => handleApprove(accessRequest)}>
          Approve
        </Button>
      </div>
    </Modal>
  ) : null;

  const diagnosticsModal = showDiagnostics ? (
    <DiagnosticsModal onClose={() => setShowDiagnostics(false)} />
  ) : null;

  if (screen === 'loading') {
    return (
      <div className="app-loading">
        Loading…
      </div>
    );
  }

  const screenshotModal = pendingScreenshotTempId ? (
    <ScreenshotPickerModal
      tempId={pendingScreenshotTempId}
      onClose={() => setPendingScreenshotTempId(null)}
    />
  ) : null;

  if (screen === 'setup') return <>{extensionModal}{screenshotModal}{diagnosticsModal}<Setup onComplete={() => setScreen('locked')} /></>;
  if (screen === 'locked') {
    return (
      <>
        {extensionModal}
        {screenshotModal}
        {diagnosticsModal}
        <Unlock onUnlocked={() => setScreen('unlocked')} onOpenDiagnostics={() => setShowDiagnostics(true)} />
      </>
    );
  }
  return <>{extensionModal}{screenshotModal}{diagnosticsModal}<AppShell /></>;
}
