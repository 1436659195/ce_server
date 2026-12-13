import React, { useRef } from 'react';
import { DesktopProvider, useDesktop } from '@/state/DesktopContext';
import { TitleBar } from '@/components/TitleBar';
import { NavRail } from '@/components/NavRail';
import { PaneDivider } from '@/components/PaneDivider';
import { ServiceNoticeBanner } from '@/components/ServiceNoticeBanner';
import { Modals } from '@/components/Modals';
import { MessagesPage } from '@/pages/MessagesPage';
import { ContactsPage } from '@/pages/ContactsPage';
import { WorkbenchPage } from '@/pages/WorkbenchPage';
import { DevicesPage } from '@/pages/DevicesPage';
import { UnlockOverlay } from '@/pages/UnlockOverlay';

const DesktopShell: React.FC = () => {
  const { locked, page, toast } = useDesktop();
  const bodyRef = useRef<HTMLDivElement | null>(null);

  return (
    <div className="app-window">
      <TitleBar />
      <div className="desktop-body" ref={bodyRef}>
        <NavRail />
        {page === 'messages' && <MessagesPage />}
        {page === 'contacts' && <ContactsPage />}
        {page === 'workbench' && <WorkbenchPage />}
        {page === 'devices' && <DevicesPage />}
        <PaneDivider shell={bodyRef} active={page !== 'devices'} />
      </div>
      {locked && <UnlockOverlay />}
      <ServiceNoticeBanner />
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
