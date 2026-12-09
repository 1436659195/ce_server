import React from 'react';
import { DesktopProvider, useDesktop } from '@/state/DesktopContext';
import { TitleBar } from '@/components/TitleBar';
import { NavRail } from '@/components/NavRail';
import { Modals } from '@/components/Modals';
import { MessagesPage } from '@/pages/MessagesPage';
import { ContactsPage } from '@/pages/ContactsPage';
import { WorkbenchPage } from '@/pages/WorkbenchPage';
import { DevicesPage } from '@/pages/DevicesPage';
import { UnlockOverlay } from '@/pages/UnlockOverlay';

const DesktopShell: React.FC = () => {
  const { locked, page, toast } = useDesktop();

  return (
    <div className="app-window">
      <TitleBar />
      <div className="desktop-body">
        <NavRail />
        {page === 'messages' && <MessagesPage />}
        {page === 'contacts' && <ContactsPage />}
        {page === 'workbench' && <WorkbenchPage />}
        {page === 'devices' && <DevicesPage />}
      </div>
      {locked && <UnlockOverlay />}
      <Modals />
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

export const App: React.FC = () => (
  <DesktopProvider>
    <DesktopShell />
  </DesktopProvider>
);
