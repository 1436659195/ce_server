import React from 'react';
import { MORI_ICON_SRC } from '@/data/avatars';
import { useDesktop } from '@/state/DesktopContext';
import { ContactsTabIcon, LaptopIcon, LockIcon, MessageTabIcon, WorkbenchTabIcon } from './Icons';

export const NavRail: React.FC = () => {
  const { page, setPage, lockApp, totalUnread, serviceRunning } = useDesktop();

  return (
    <aside className="nav-rail" aria-label="主导航">
      <div className="rail-top">
        <img src={MORI_ICON_SRC} alt="Mori" className="rail-logo" />
        <nav className="rail-nav">
          <button
            className={`rail-btn ${page === 'messages' ? 'active' : ''}`}
            type="button"
            title="消息"
            aria-label="消息"
            onClick={() => setPage('messages')}
          >
            <MessageTabIcon />
            {totalUnread > 0 && <span className="rail-badge">{totalUnread}</span>}
          </button>

          <button
            className={`rail-btn ${page === 'contacts' ? 'active' : ''}`}
            type="button"
            title="联系人"
            aria-label="联系人"
            onClick={() => setPage('contacts')}
          >
            <ContactsTabIcon />
          </button>

          <button
            className={`rail-btn ${page === 'workbench' ? 'active' : ''}`}
            type="button"
            title="工作台"
            aria-label="工作台"
            onClick={() => setPage('workbench')}
          >
            <WorkbenchTabIcon />
          </button>

          <button
            className={`rail-btn ${page === 'devices' ? 'active' : ''}`}
            type="button"
            title="电脑与服务"
            aria-label="电脑与服务"
            onClick={() => setPage('devices')}
          >
            <LaptopIcon />
          </button>
        </nav>
      </div>

      <div className="rail-bottom">
        <button className="rail-btn" type="button" title="锁定" aria-label="锁定" onClick={lockApp}>
          <LockIcon size={18} />
        </button>
        <button
          className={`rail-me ${serviceRunning ? '' : 'offline'}`}
          type="button"
          title="电脑与服务"
          aria-label="我"
          onClick={() => setPage('devices')}
        >
          我
        </button>
      </div>
    </aside>
  );
};
