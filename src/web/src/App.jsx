import { useEffect, useState, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, NavLink, Navigate, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { api, adminApi, tokens, isImpersonating, registerMutationConfirm, adminRole } from './api.js';
import Login from './user/Login.jsx';
import Pay from './Pay.jsx';
import Quote from './Quote.jsx';
import Dashboard from './user/Dashboard.jsx';
import Schedules from './user/Schedules.jsx';
// Lazy: the calendar pulls in the Hebrew-calendar engine (~60KB gzip) — load it
// only when the לוח tab is opened.
const Calendar = lazy(() => import('./user/Calendar.jsx'));
import Settings from './user/Settings.jsx';
import Help from './user/Help.jsx';
import Order from './user/Order.jsx';
import { ReadOnlyBanner } from './user/ReadOnlyBanner.jsx';
import AdminLogin from './admin/AdminLogin.jsx';
import WaAdminLogin from './admin/WaAdminLogin.jsx';
import Users from './admin/Users.jsx';
import Devices from './admin/Devices.jsx';
import { Monitoring, DeviceHealth, CallLogs, Commands, AdminSchedules, SystemSettings, Admins } from './admin/Misc.jsx';
import Audit from './admin/Audit.jsx';
import Database from './admin/Database.jsx';
import { CallFlow } from './admin/CallFlow.jsx';
import { Recordings } from './admin/Recordings.jsx';
import AdminHistory from './admin/History.jsx';
import VoiceCosts from './admin/VoiceCosts.jsx';
import Finance from './admin/Finance.jsx';
import SupplierInvoices from './admin/SupplierInvoices.jsx';
import PeriodClose from './admin/PeriodClose.jsx';
import { SupportInbox } from './admin/Support.jsx';
import { Crm } from './admin/Crm.jsx';
import { Orders } from './admin/Orders.jsx';
import { ContactCard } from './admin/ContactCard.jsx';
import { Tasks } from './admin/Tasks.jsx';
import { WhatsappAdmin } from './admin/Whatsapp.jsx';
import { Emails } from './admin/Emails.jsx';
import { Docs } from './admin/Docs.jsx';
import { Logo, Wordmark, useInterval, Modal, Button } from './ui.jsx';
import {
  LayoutGrid, CalendarClock, CalendarDays, History as HistoryIcon, Settings as SettingsIcon,
  Activity, Users as UsersIcon, Plug, PhoneCall, GitBranch, Wallet, Mic,
  ShieldCheck, ScrollText, Database as DatabaseIcon, ChevronDown, AudioLines, Headset, Inbox, Handshake, ShoppingCart, ListChecks, MessageCircle, Mail, BookOpen,
  ReceiptText, ClipboardCheck,
} from 'lucide-react';

// While impersonating, api.js blocks every mutation until this modal approves it
// (registerMutationConfirm) — an admin change to someone else's account must be
// deliberate, whatever screen it comes from.
function ImpersonationGuard() {
  const [pending, setPending] = useState(null); // {resolve} of the awaiting mutation
  useEffect(() => {
    registerMutationConfirm(() => new Promise((resolve) => setPending({ resolve })));
    return () => registerMutationConfirm(null);
  }, []);
  const answer = (ok) => { pending?.resolve(ok); setPending(null); };
  // Wrapped in its own stacking context ABOVE every other modal (z-50): the
  // guard fires from inside open dialogs (plan/schedule editors) and must never
  // sit behind them — an invisible confirm would look like a hung save.
  return (
    <div className="relative z-[60]">
      <Modal open={!!pending} onClose={() => answer(false)} title="אישור פעולה — מצב התחזות">
        <p className="text-sm mb-4">אתה פועל בחשבון של משתמש אחר. השינוי יחול על החשבון שלו — להמשיך?</p>
        <div className="flex gap-2 justify-end">
          <Button variant="ghost" onClick={() => answer(false)}>ביטול</Button>
          <Button onClick={() => answer(true)}>אישור</Button>
        </div>
      </Modal>
    </div>
  );
}

// ── user panel shell per the mockup: sticky topbar (brand ✦ + user chip),
//    desktop inline nav, mobile bottom tab bar ──
const TABS = [
  { to: '/', label: 'ראשי', Icon: LayoutGrid, end: true },
  { to: '/schedules', label: 'תוכניות', Icon: CalendarClock },
  { to: '/calendar', label: 'לוח', Icon: CalendarDays },
  // מוקד השירות took היסטוריה's slot (user, 2026-10-29); the activity log is
  // now the third view of תוכניות (/schedules?view=history).
  { to: '/help', label: 'מוקד השירות', Icon: Headset },
  // The customer's own orders: order from the catalog, pay by card or with a representative.
  { to: '/order', label: 'הזמנות', Icon: ShoppingCart },
  { to: '/settings', label: 'הגדרות', Icon: SettingsIcon },
];

function UserLayout() {
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [demo, setDemo] = useState(false);
  // A read-only (showcase) session: the server refuses the private parts of
  // הגדרות, so that tab is not offered. null = not known yet; pages that must
  // not even ask (היסטוריה inside תוכניות) read it from the outlet context and
  // wait for a real answer instead of fetching /me again.
  const [readOnly, setReadOnly] = useState(null);
  const tabs = readOnly ? TABS.filter((t) => t.to !== '/settings' && t.to !== '/order') : TABS;
  // Shared accounts: every account this login's address may enter (own first).
  // More than one → the name in the header becomes a select box.
  const [accounts, setAccounts] = useState([]);
  const [me, setMe] = useState(null);
  const [identity, setIdentity] = useState(null);
  useEffect(() => {
    if (tokens.user) api.get('/me').then((r) => {
      setName(r.user.full_name); setDemo(Boolean(r.demo)); setAccounts(r.accounts || []); setMe(Number(r.user.id));
      setReadOnly(Boolean(r.read_only));
      setIdentity(r.identity_email || r.view_as_email || null);
    }).catch(() => {});
  }, []);
  const [switching, setSwitching] = useState(false);
  const [switchErr, setSwitchErr] = useState(null);
  // An impersonating admin sees the box of the account's owner; moving through
  // it enters the other account as the admin, after its own confirm dialog.
  const [adminMove, setAdminMove] = useState(null); // the account awaiting the admin's confirm
  const switchAccount = async (userId, confirmed = false) => {
    if (!userId || userId === me || switching) return;
    if (isImpersonating() && !confirmed) { setAdminMove(accounts.find((a) => a.id === userId) || null); return; }
    setAdminMove(null);
    setSwitching(true); setSwitchErr(null);
    try {
      const r = await (confirmed ? api.postConfirmed : api.post)('/me/switch', { user_id: userId });
      tokens.user = r.token;
      window.location.assign('/'); // full remount as the other account
    } catch (e) { setSwitching(false); setSwitchErr(e?.message || 'המעבר נכשל'); }
  };
  // Desktop: inline in the header. Phone: its own slim bar under the header —
  // the header has no room at ~390px (memory: every layout must fit a phone).
  const accountSelect = (cls) => (
    <select value={me ?? ''} disabled={switching} title={identity ? `החשבונות שיש לכתובת ${identity} גישה אליהם` : 'מעבר בין החשבונות שלך'}
      className={`border border-line rounded-[10px] px-2 py-1.5 bg-surface text-sm text-ink cursor-pointer ${cls}`}
      onChange={(e) => switchAccount(Number(e.target.value))}>
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>{a.full_name}{a.is_home ? '' : a.read_only ? ' (צפייה)' : ' (גישה)'}</option>
      ))}
    </select>
  );
  // תשובות צוות שטרם נקראו — מונה על כפתור ה-?; נדגם כל דקה + מתעדכן מיד
  // כשפותחים שיחה ב-/help (אירוע support-unread-changed).
  const [supportUnread, setSupportUnread] = useState(0);
  useEffect(() => {
    if (!tokens.user) return undefined;
    const fetchUnread = () => api.get('/support/unread').then((r) => setSupportUnread(r.unread)).catch(() => {});
    fetchUnread();
    const t = setInterval(fetchUnread, 60_000);
    window.addEventListener('support-unread-changed', fetchUnread);
    return () => { clearInterval(t); window.removeEventListener('support-unread-changed', fetchUnread); };
  }, []);
  if (!tokens.user) return <Navigate to="/login" replace />;

  // When an admin is impersonating, the user token carries `imp` (the admin's id).
  const impersonating = isImpersonating();

  const deskCls = ({ isActive }) =>
    `px-3 py-1.5 rounded-[10px] text-sm font-medium ${isActive ? 'bg-[#E4EFFE] text-accent-dk font-bold' : 'text-muted hover:text-ink'}`;
  const tabCls = ({ isActive }) =>
    `flex-1 text-center text-xs no-underline py-1.5 rounded-[10px] ${isActive ? 'text-accent-dk bg-[#E4EFFE] font-bold' : 'text-muted'}`;
  // Unread team answers — a red count on the מוקד השירות tab (desktop and mobile).
  const unreadBadge = supportUnread > 0 ? (
    <span className="absolute -top-2 -start-3 min-w-[18px] h-[18px] px-1 rounded-full bg-[#e11d48] text-white text-[11px] font-bold grid place-items-center leading-none">
      {supportUnread}
    </span>
  ) : null;

  return (
    <div className="min-h-screen pb-[84px] md:pb-10">
      {impersonating && <ImpersonationGuard />}
      {impersonating && (
        <Modal open={!!adminMove} onClose={() => setAdminMove(null)} title="כניסה לחשבון אחר — מצב התחזות">
          <p className="text-sm mb-4">
            להיכנס כמנהל לחשבון <b>{adminMove?.full_name}</b>?
            {identity ? <> זהו חשבון שלכתובת <span dir="ltr">{identity}</span> יש גישה אליו.</> : null} הכניסה תירשם ביומן הפעולות על שמך.
          </p>
          <div className="flex gap-2 justify-end">
            <Button variant="ghost" onClick={() => setAdminMove(null)}>ביטול</Button>
            <Button onClick={() => switchAccount(adminMove.id, true)}>כניסה לחשבון</Button>
          </div>
        </Modal>
      )}
      {impersonating && (
        <div className="bg-ink text-white text-sm px-6 py-2 flex items-center justify-between gap-3">
          <span>מצב התחזות{name ? ` — צופה כ${name}` : ''}</span>
          <button className="font-medium underline whitespace-nowrap cursor-pointer hover:opacity-80"
            onClick={() => nav('/admin')}>חזרה לפאנל הניהול ←</button>
        </div>
      )}
      {demo && !impersonating && (
        <div className="bg-[#F49200] text-white text-sm px-6 py-2 text-center font-medium">
          מצב הדגמה — בחשבון שלכם מכשיר לדוגמה כדי להתנסות במערכת. כשמכשיר אמיתי יצורף לחשבון, מכשיר הדוגמה יוסר אוטומטית.
        </div>
      )}
      {!impersonating && <ReadOnlyBanner readOnly={readOnly} accounts={accounts} onHome={switchAccount} />}
      <header className="flex items-center justify-between px-6 py-3.5 border-b border-line bg-bg sticky top-0 z-10">
        <div className="flex items-center cursor-pointer select-none"
          onClick={() => nav('/')} role="button" title="לדף הבית">
          <Wordmark size={40} />
        </div>
        <nav className="hidden md:flex gap-1 items-center">
          {tabs.map((t) => (
            <NavLink key={t.to} to={t.to} end={t.end} className={deskCls} title={t.to === '/help' && supportUnread ? `${supportUnread} תשובות חדשות` : undefined}>
              <span className="relative flex items-center gap-1.5"><t.Icon size={15} strokeWidth={2} />{t.label}{t.to === '/help' && unreadBadge}</span>
            </NavLink>
          ))}
        </nav>
        <div className="flex items-center gap-2.5 font-medium text-muted">
          {accounts.length > 1 ? accountSelect('hidden md:block max-w-[220px] truncate') : (
            <span className="hidden sm:inline">{name}</span>
          )}
          <span className="w-8 h-8 rounded-full bg-surface2 border border-line grid place-items-center font-bold text-accent-dk">
            {name ? name[0] : '·'}
          </span>
          <button className="text-muted text-sm cursor-pointer hover:text-ink" onClick={() => { tokens.user = null; nav('/login'); }}>יציאה</button>
        </div>
      </header>
      {accounts.length > 1 && (
        <div className="md:hidden flex items-center gap-2 px-4 py-2 border-b border-line bg-surface2 text-sm">
          <span className="text-muted shrink-0">חשבון:</span>
          {accountSelect('flex-1 min-w-0')}
        </div>
      )}
      {switchErr && (
        <div className="bg-[#fde8ec] text-[#e11d48] text-sm px-6 py-2 text-center">{switchErr}</div>
      )}
      <main className="max-w-[1040px] mx-auto px-6 py-8">
        <Outlet context={{ readOnly }} />
      </main>
      <nav className="fixed bottom-0 inset-x-0 z-20 flex bg-surface border-t border-line px-2.5 pt-2 pb-[calc(8px+env(safe-area-inset-bottom))] md:hidden">
        {tabs.map((t) => (
          <NavLink key={t.to} to={t.to} end={t.end} className={tabCls}>
            <span className="relative inline-block"><t.Icon size={20} strokeWidth={1.9} className="mx-auto mb-0.5" />{t.to === '/help' && unreadBadge}</span>
            <span className="block">{t.label}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

// Admin nav grouped into sections — a flat top bar stopped scaling past ~10 pages.
// Section-less first group = top-level links. (The commands page is intentionally
// absent: it's a drill-down from the monitoring tiles.)
const ADMIN_NAV = [
  {
    items: [
      { to: '/admin', label: 'ניטור', Icon: Activity, end: true },
      { to: '/admin/support', label: 'פניות', Icon: Inbox, badge: 'support' },
    ],
  },
  {
    title: 'ניהול',
    items: [
      { to: '/admin/crm', label: 'מכירות ולידים', Icon: Handshake, superadmin: true },
      { to: '/admin/orders', label: 'הזמנות', Icon: ShoppingCart, superadmin: true },
      { to: '/admin/tasks', label: 'משימות', Icon: ListChecks, badge: 'tasks' },
      { to: '/admin/users', label: 'משתמשים', Icon: UsersIcon },
      { to: '/admin/devices', label: 'מכשירים', Icon: Plug, children: [
        { to: '/admin/devices', label: 'מכשירים', end: true },
        { to: '/admin/devices/demo', label: 'מכשירי הדגמה' },
        { to: '/admin/devices/installers', label: 'קובצי התקנה' },
        { to: '/admin/devices/inventory', label: 'מלאי' },
      ] },
      { to: '/admin/schedules', label: 'תזמונים', Icon: CalendarClock },
    ],
  },
  {
    title: 'פעילות',
    items: [
      { to: '/admin/history', label: 'היסטוריה', Icon: HistoryIcon },
      { to: '/admin/call-logs', label: 'שיחות', Icon: PhoneCall },
      { to: '/admin/whatsapp', label: 'וואטסאפ', Icon: MessageCircle },
      { to: '/admin/emails', label: 'אימיילים', Icon: Mail },
      { to: '/admin/call-flow', label: 'תרשים שיחה', Icon: GitBranch },
      { to: '/admin/recordings', label: 'הקלטות מענה', Icon: AudioLines },
    ],
  },
  {
    title: 'כספים',
    items: [
      { to: '/admin/finance', label: 'הכנסות והוצאות', Icon: Wallet, superadmin: true },
      { to: '/admin/supplier-invoices', label: 'חשבוניות ספקים', Icon: ReceiptText, superadmin: true },
      { to: '/admin/period-close', label: 'סגירת תקופה', Icon: ClipboardCheck, superadmin: true },
      { to: '/admin/voice-costs', label: 'עלויות AI וקול', Icon: Mic, superadmin: true },
    ],
  },
  {
    title: 'מערכת',
    items: [
      { to: '/admin/docs', label: 'תיעוד', Icon: BookOpen, superadmin: true },
      { to: '/admin/settings', label: 'הגדרות', Icon: SettingsIcon },
      { to: '/admin/admins', label: 'מנהלים', Icon: ShieldCheck, superadmin: true },
      { to: '/admin/audit', label: 'ביקורת', Icon: ScrollText },
      { to: '/admin/db', label: 'מסד נתונים', Icon: DatabaseIcon, superadmin: true },
    ],
  },
];

function AdminNav({ onNavigate, badges = {} }) {
  const isSuper = adminRole() === 'superadmin';
  const { pathname } = useLocation();
  // Folded/unfolded state per section title AND per nav item with children,
  // remembered across reloads (default: all open).
  const [folded, setFolded] = useState(() => {
    try { return JSON.parse(localStorage.getItem('adminNavFolded')) || {}; } catch { return {}; }
  });
  const toggle = (title) => {
    setFolded((f) => {
      const next = { ...f, [title]: !f[title] };
      localStorage.setItem('adminNavFolded', JSON.stringify(next));
      return next;
    });
  };
  const linkCls = ({ isActive }) =>
    `block px-3 py-1.5 rounded-[10px] text-sm font-medium transition-colors ${isActive ? 'bg-accent text-white shadow-sm' : 'text-white/72 hover:bg-white/10 hover:text-white'}`;
  const subLinkCls = ({ isActive }) =>
    `block px-3 py-1.5 rounded-[9px] text-sm transition-colors ${isActive ? 'bg-white/12 text-white font-semibold' : 'text-white/55 hover:text-white hover:bg-white/8'}`;
  // A nav item that owns a submenu: an expander row (bold while you're inside its
  // section) over indented child links. Fold state is keyed by the parent's path.
  const renderItem = (it) => {
    if (!it.children) {
      return (
        <NavLink key={it.to} to={it.to} end={it.end} className={linkCls} onClick={onNavigate}>
          <span className="flex items-center gap-2">
            {it.Icon && <it.Icon size={15} strokeWidth={1.9} className="shrink-0 opacity-80" />}
            {it.label}
            {it.badge && badges[it.badge] > 0 && (
              <span className="ms-auto min-w-5 h-5 px-1.5 rounded-full bg-[#e34948] text-white text-[11px] font-bold grid place-items-center leading-none">
                {badges[it.badge] > 99 ? '99+' : badges[it.badge]}
              </span>
            )}
          </span>
        </NavLink>
      );
    }
    const inSection = pathname === it.to || pathname.startsWith(`${it.to}/`);
    const open = !folded[it.to];
    return (
      <div key={it.to}>
        <button
          className={`w-full flex items-center gap-2 px-3 py-1.5 rounded-[10px] text-sm font-medium cursor-pointer select-none transition-colors ${inSection ? 'text-white' : 'text-white/72 hover:bg-white/10 hover:text-white'}`}
          onClick={() => toggle(it.to)}
        >
          {it.Icon && <it.Icon size={15} strokeWidth={1.9} className="shrink-0 opacity-80" />}
          <span className={inSection ? 'font-bold' : ''}>{it.label}</span>
          <ChevronDown size={13} className={`ms-auto transition-transform duration-150 ${open ? '' : '-rotate-90'}`} />
        </button>
        {open && (
          <div className="ms-6 mt-0.5 space-y-0.5 border-s border-white/12 ps-2">
            {it.children.map((c) => (
              <NavLink key={c.to} to={c.to} end={c.end} className={subLinkCls} onClick={onNavigate}>
                {c.label}
              </NavLink>
            ))}
          </div>
        )}
      </div>
    );
  };
  return (
    <nav className="space-y-4">
      {ADMIN_NAV
        .map((sec) => ({ ...sec, items: sec.items.filter((it) => !it.superadmin || isSuper) }))
        .filter((sec) => sec.items.length)
        .map((sec, i) => (
        <div key={i}>
          {sec.title && (
            <button
              className="w-full flex items-center justify-between text-white/40 hover:text-white/80 text-[11px] font-bold tracking-wide px-3 mb-1 cursor-pointer select-none transition-colors"
              onClick={() => toggle(sec.title)}
            >
              <span>{sec.title}</span>
              <ChevronDown size={13} className={`transition-transform duration-150 ${folded[sec.title] ? '-rotate-90' : ''}`} />
            </button>
          )}
          {!(sec.title && folded[sec.title]) && (
            <div className="space-y-0.5">
              {sec.items.map((it) => renderItem(it))}
            </div>
          )}
        </div>
      ))}
    </nav>
  );
}

function AdminLayout() {
  const nav = useNavigate();
  const [ver, setVer] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // Collapsible sidebar; the choice survives reloads.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('adminNavCollapsed') === '1');
  const toggleCollapsed = () => {
    setCollapsed((c) => {
      localStorage.setItem('adminNavCollapsed', c ? '0' : '1');
      return !c;
    });
  };
  useEffect(() => {
    fetch('/healthz').then((r) => r.json()).then(setVer).catch(() => {});
  }, []);

  // מונה פניות חדשות ל"כדור" בתפריט: נטען מיד, מתרענן כל דקה, ומיידית כשעמוד
  // הפניות משנה סטטוס (אירוע support-count-changed).
  const [supportCount, setSupportCount] = useState(0);
  const [taskCount, setTaskCount] = useState(0); // open tasks due today/overdue
  const fetchCount = () => {
    if (!tokens.admin) return;
    adminApi.get('/support/count').then((r) => setSupportCount(r.new)).catch(() => {});
    adminApi.get('/tasks/count').then((r) => setTaskCount(r.due)).catch(() => {});
  };
  useEffect(() => {
    fetchCount();
    window.addEventListener('support-count-changed', fetchCount);
    window.addEventListener('task-count-changed', fetchCount);
    return () => {
      window.removeEventListener('support-count-changed', fetchCount);
      window.removeEventListener('task-count-changed', fetchCount);
    };
  }, []);
  useInterval(fetchCount, 60000);

  if (!tokens.admin) return <Navigate to="/admin/login" replace />;

  const brand = (
    <div className="brand-dark text-white font-bold text-[19px] flex items-center gap-2 cursor-pointer select-none"
      onClick={() => { setMenuOpen(false); nav('/admin'); }} role="button" title="לדף הבית">
      <span className="shrink-0"><Logo size={30} /></span>
      <span className="flex items-center gap-1.5">ניהול · <Wordmark size={30} /></span>
    </div>
  );
  const logout = () => { tokens.admin = null; nav('/admin/login'); };

  return (
    <div className="admin-shell min-h-screen md:flex">
      {/* Desktop sidebar (RTL: first flex child = right side); collapses to a slim rail */}
      <aside className={`admin-sidebar hidden md:flex flex-col shrink-0 border-l border-white/10 sticky top-0 h-screen overflow-y-auto py-4 gap-5 transition-all duration-200 ${collapsed ? 'w-14 px-2 items-center' : 'w-56 px-3'}`}>
        {collapsed ? (
          <span className="brand-dark text-white cursor-pointer select-none"
            onClick={() => nav('/admin')} role="button" title="ניהול — זימנא"><Logo size={30} /></span>
        ) : brand}
        <button
          className="text-white/45 hover:text-white cursor-pointer text-lg leading-none self-start px-1"
          title={collapsed ? 'הרחב תפריט' : 'צמצם תפריט'}
          onClick={toggleCollapsed}
        >{collapsed ? '«' : '»'}</button>
        {!collapsed && <AdminNav badges={{ support: supportCount, tasks: taskCount }} />}
        {!collapsed && (
          <div className="mt-auto space-y-2">
            <button className="block w-full text-right px-3 py-1.5 text-sm text-white/60 cursor-pointer hover:text-white hover:bg-white/10 rounded-[10px]" onClick={logout}>יציאה</button>
            {ver?.version && (
              <div className="px-3 text-white/35 text-xs" dir="ltr">v {ver.version}{ver.version_date ? ` · ${ver.version_date}` : ''}</div>
            )}
          </div>
        )}
      </aside>

      {/* Mobile: top bar + drawer */}
      <header className="admin-sidebar md:hidden flex items-center justify-between px-4 py-3 border-b border-white/10 sticky top-0 z-20">
        {brand}
        <button className="text-2xl px-2 cursor-pointer text-white/90" aria-label="תפריט" onClick={() => setMenuOpen(true)}>☰</button>
      </header>
      {menuOpen && (
        <div className="md:hidden fixed inset-0 z-30" onClick={() => setMenuOpen(false)}>
          <div className="absolute inset-0 bg-black/40" />
          <div className="admin-sidebar absolute top-0 bottom-0 right-0 w-64 shadow-xl px-3 py-4 flex flex-col gap-5 overflow-y-auto"
            onClick={(e) => e.stopPropagation()}>
            {brand}
            <AdminNav onNavigate={() => setMenuOpen(false)} badges={{ support: supportCount, tasks: taskCount }} />
            <button className="mt-auto block w-full text-right px-3 py-1.5 text-sm text-white/60 cursor-pointer hover:text-white" onClick={logout}>יציאה</button>
          </div>
        </div>
      )}

      <main className="flex-1 min-w-0 px-6 py-8">
        <div className="max-w-5xl mx-auto">
          <Outlet />
        </div>
      </main>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/pay/:token" element={<Pay />} />
        <Route path="/quote/:token" element={<Quote />} />
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route path="/admin/wa-login/:token" element={<WaAdminLogin />} />
        <Route element={<UserLayout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/schedules" element={<Schedules />} />
          <Route path="/calendar" element={<Suspense fallback={<p className="text-muted">טוען…</p>}><Calendar /></Suspense>} />
          <Route path="/history" element={<Navigate to="/schedules?view=history" replace />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/help" element={<Help />} />
          <Route path="/order" element={<Order />} />
        </Route>
        <Route path="/admin" element={<AdminLayout />}>
          <Route index element={<Monitoring />} />
          <Route path="support" element={<SupportInbox />} />
          <Route path="crm" element={<Crm />} />
          <Route path="orders" element={<Orders />} />
          <Route path="contact" element={<ContactCard />} />
          <Route path="tasks" element={<Tasks />} />
          <Route path="users" element={<Users />} />
          <Route path="devices" element={<Devices />} />
          <Route path="devices/:section" element={<Devices />} />
          <Route path="schedules" element={<AdminSchedules />} />
          <Route path="call-logs" element={<CallLogs />} />
          <Route path="whatsapp" element={<WhatsappAdmin />} />
          <Route path="emails" element={<Emails />} />
          <Route path="history" element={<AdminHistory />} />
          <Route path="voice-costs" element={<VoiceCosts />} />
          <Route path="finance" element={<Finance />} />
          <Route path="supplier-invoices" element={<SupplierInvoices />} />
          <Route path="period-close" element={<PeriodClose />} />
          <Route path="call-flow" element={<CallFlow />} />
          <Route path="recordings" element={<Recordings />} />
          <Route path="commands" element={<Commands />} />
          <Route path="health" element={<DeviceHealth />} />
          <Route path="settings" element={<SystemSettings />} />
          <Route path="admins" element={<Admins />} />
          <Route path="audit" element={<Audit />} />
          <Route path="db" element={<Database />} />
          <Route path="docs" element={<Docs />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
