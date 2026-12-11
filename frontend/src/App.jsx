import React, { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import {
  Home,
  Layers,
  LogOut,
  User,
  Menu,
  X,
  ChevronDown,
  AlertTriangle,
  LayoutGrid,
  Copy,
  FileSpreadsheet,
  Trash2,
  Search,
  Eye,
  ShieldCheck,
  Server,
  PlusSquare,
  FilePlus,
  KeyRound,
  CheckCircle2,
  Loader2,
  Check,
  Info
} from 'lucide-react';
import Login from './components/Login';
import FioriLaunchpad from './components/FioriLaunchpad';
import { ToastProvider, toast } from './context/ToastContext';
import ForcePasswordChange from './components/ForcePasswordChange';
import AddServerModal from './components/AddServerModal';

import Sidebar from './components/layout/Sidebar';
import CommandPalette from './components/layout/CommandPalette';
import Modal from './components/Modal';
import PasswordModal from './components/PasswordModal';
import {
  checkSession,
  logoutUser,
  getAuthConfig,
  getSapSessionStatus,
  selectSapSession,
  getAvailableServers,
  setSelectedServerHeader,
  prefetchPlants,
  getServerModules
} from './services/api';
import { MODULE_REGISTRY, getModuleKeyForAction, getAppKeyForAction, normalizePermissions, ALL_BOM_APPS, hasCardPermission } from '@shared/modules.js';
import rexaEdgeLogo from './assets/rexaedge_logo.png';
import rexaEdgeFullColourLogo from './assets/rexaedge_full_colour.png';
import HomePage from './components/HomePage';
import activityTracker from './services/activityTracker';
import { formatEnvironment, formatDisplayName } from './utils/textFormatters';
import { getNewestActiveServer } from './utils/serverUtils';
import { RouterProvider, useRouter, Link } from './context/RouterContext';
import {
  ROUTES,
  ROUTE_IDS,
  ACTION_TO_ROUTE_ID,
  SUBVIEW_TO_ROUTE_ID,
  normalizePath,
  isInternalPath,
  resolveLegacyRedirect,
  getRouteByPath,
  getRouteById,
  routeTo,
  isKnownRoute,
  isProtectedRoute,
  isAuthRoute,
  saveIntendedPath,
  popIntendedPath,
  clearIntendedPath
} from './config/routes';
import AccessDeniedView from './components/AccessDeniedView';
import NotFoundView from './components/NotFoundView';

// Route-level views are code-split: each loads on first navigation.
const CopyBomView = lazy(() => import('./components/CopyBomView'));
const DeleteBomView = lazy(() => import('./components/DeleteBomView'));
const BomExplorerView = lazy(() => import('./components/BomExplorerView'));
const BulkBomView = lazy(() => import('./components/BulkBomView'));
const ValidateBomView = lazy(() => import('./components/ValidateBomView'));
const CreateBomView = lazy(() => import('./components/CreateBomView'));
const BulkCreateBomView = lazy(() => import('./components/BulkCreateBomView'));
const ChangeBomView = lazy(() => import('./components/ChangeBomView'));
const DesignSystemShowcase = lazy(() => import('./components/dev/DesignSystemShowcase'));
const MyServersView = lazy(() => import('./components/MyServersView'));
const MyActivityView = lazy(() => import('./components/MyActivityView'));
import ContactModal from './components/ContactModal';
import './components/ServerRoles.css';
const AdminView = lazy(() => import('./components/AdminView'));

// Single BOM operations kept alive while they run (see keep-alive in AppContent)
const KEEP_ALIVE_LABELS = { create_bom: 'Create BOM', copy_bom: 'Copy BOM', change_bom: 'Change BOM', delete_bom: 'Delete BOM' };

function AppContent({
  initialUser = null,
  initialCheckingAuth = true,
  initialServers = [],
  initialSelectedServer = null,
  initialActiveTab = 'home',
  initialLaunchpadSubView = 'home',
  initialEnabledModules = ['bom']
} = {}) {
  const router = useRouter();
  const [user, setUser] = useState(initialUser);
  const [authConfig, setAuthConfig] = useState(null);
  const [isCheckingAuth, setIsCheckingAuth] = useState(initialCheckingAuth);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState(false);

  // SAP Server selection state (dynamically loaded per user permissions)
  const [availableServers, setAvailableServers] = useState(initialServers);
  const [selectedServer, setSelectedServer] = useState(initialSelectedServer);
  const [currentSystem, setCurrentSystem] = useState('DEV'); // 'DEV' | 'QA' | 'PROD'
  const [enabledModules, setEnabledModules] = useState(initialEnabledModules);
  const [isLoadingServers, setIsLoadingServers] = useState(false);
  const [serverLoadError, setServerLoadError] = useState(null);
  const [serverListLoaded, setServerListLoaded] = useState(initialServers.length > 0);

  // Application view state - defaults to modern Home page matching RexaEdge ERP portal
  const getInitialActiveTab = () => {
    if (initialActiveTab === 'launchpad' && (!initialLaunchpadSubView || initialLaunchpadSubView === 'home')) return 'home';
    if (initialActiveTab && initialActiveTab !== 'home') return initialActiveTab;
    const path = normalizePath(router?.pathname || (typeof window !== 'undefined' ? window.location.pathname : '/home'));
    if (!isKnownRoute(path) && path !== '/' && !isAuthRoute(path)) return 'not_found';
    if (path === '/dev/design-system') return import.meta.env.DEV ? 'dev_design_system' : 'not_found';
    if (path.startsWith('/admin')) return 'admin';
    if (path === '/products/bom/create/single') return 'create_bom';
    if (path === '/products/bom/create/bulk') return 'bulk_create_bom';
    if (path === '/products/bom/copy/single') return 'copy_bom';
    if (path === '/products/bom/copy/bulk') return 'bulk_bom';
    if (path === '/products/bom/change/single' || path === '/products/bom/change') return 'change_bom';
    if (path === '/products/bom/display') return 'bom_explorer';
    if (path === '/products/bom/validate') return 'validate_bom';
    if (path === '/products/bom/delete') return 'delete_bom';
    if (path === '/my-servers') return 'my_servers';
    if (path === '/my-activity') return 'my_activity';
    if (path === '/products' || path === '/launchpad') return 'home';
    if (path.startsWith('/products')) return 'launchpad';
    if (path === '/home' || path === '/') return 'home';
    if (path === '/about' || path === '/contact' || isAuthRoute(path)) return 'home';
    return 'not_found';
  };

  const getInitialLaunchpadSubView = () => {
    if (initialLaunchpadSubView && initialLaunchpadSubView !== 'home') return initialLaunchpadSubView;
    const path = normalizePath(router?.pathname || (typeof window !== 'undefined' ? window.location.pathname : '/home'));
    if (path === '/products/bom/create') return 'bom_create_operations';
    if (path === '/products/bom/copy') return 'bom_copy_operations';
    if (path === '/products/bom') return 'bom_operations';
    return 'bom_operations';
  };

  const [activeTab, setActiveTab] = useState(getInitialActiveTab); // 'home' | 'launchpad' | 'copy_bom' | 'delete_bom' | 'bom_explorer' | 'validate_bom' | 'bulk_bom' | 'admin' | 'not_found' | 'access_denied'
  const [launchpadSubView, setLaunchpadSubView] = useState(getInitialLaunchpadSubView); // 'home' | 'bom_operations' | 'bom_create_operations' | 'bom_copy_operations'

  // Keep-alive for single BOM operations (Create, Copy, Change, Delete): while one is running in SAP,
  // leaving its page only hides it, so coming back shows the same progress or result instead of a
  // blank form. A run that finishes while hidden stays until the user has looked at it.
  const [busyTabs, setBusyTabs] = useState({});
  const [unseenResultTabs, setUnseenResultTabs] = useState({});
  const activeTabRef = useRef(activeTab);
  // Kept in sync during render: a screen reports its state from its own effect, which runs
  // before this component's effects, so an effect-only update would still see the old page.
  activeTabRef.current = activeTab;
  const busyRef = useRef({});
  useEffect(() => {
    setUnseenResultTabs((prev) => {
      if (!prev[activeTab]) return prev;
      const next = { ...prev };
      delete next[activeTab];
      return next;
    });
  }, [activeTab]);

  const handleOperationBusyChange = useCallback((tab, busy) => {
    const wasBusy = Boolean(busyRef.current[tab]);
    busyRef.current = { ...busyRef.current, [tab]: Boolean(busy) };
    setBusyTabs((prev) => (Boolean(prev[tab]) === Boolean(busy) ? prev : { ...prev, [tab]: Boolean(busy) }));
    // Only a run that was going and ended while the user was elsewhere counts as an unseen result
    if (wasBusy && !busy && activeTabRef.current !== tab) {
      setUnseenResultTabs((prev) => ({ ...prev, [tab]: true }));
    }
  }, []);

  // Operations running or finished on another page: shown in a tray so the user can go back
  const backgroundOps = Object.keys(KEEP_ALIVE_LABELS).filter(
    (tab) => tab !== activeTab && (busyTabs[tab] || unseenResultTabs[tab])
  );

  const isViewAlive = (tab) => activeTab === tab || Boolean(busyTabs[tab]) || Boolean(unseenResultTabs[tab]);
  const keepAliveStyle = (tab) => ({ display: activeTab === tab ? 'contents' : 'none' });

  const getPathForView = (tab, subView) => {
    if (tab === 'home') return '/home';
    if (tab === 'launchpad') {
      if (subView === 'bom_operations') return '/products/bom';
      if (subView === 'bom_create_operations') return '/products/bom/create';
      if (subView === 'bom_copy_operations') return '/products/bom/copy';
      return '/home';
    }
    if (tab === 'admin_users') return '/admin/users';
    if (tab === 'admin_servers') return '/admin/servers';
    if (tab === 'admin_permissions') return '/admin/permissions';
    if (tab === 'admin_allowlist') return '/admin/allowlist';
    if (tab === 'admin_logs') return '/admin/logs/audit';
    if (tab === 'admin') {
      if (subView === 'servers') return '/admin/servers';
      if (subView === 'permissions') return '/admin/permissions';
      if (subView === 'allowlist') return '/admin/allowlist';
      if (subView === 'logs' || subView === 'audit' || subView === 'activity-logs') return '/admin/logs/audit';
      return '/admin/users';
    }
    if (tab === 'create_bom') return '/products/bom/create/single';
    if (tab === 'bulk_create_bom') return '/products/bom/create/bulk';
    if (tab === 'copy_bom') return '/products/bom/copy/single';
    if (tab === 'bulk_bom') return '/products/bom/copy/bulk';
    if (tab === 'change_bom') return '/products/bom/change/single';
    if (tab === 'bom_explorer') return '/products/bom/display';
    if (tab === 'validate_bom') return '/products/bom/validate';
    if (tab === 'delete_bom') return '/products/bom/delete';
    if (tab === 'my_servers') return '/my-servers';
    if (tab === 'my_activity') return '/my-activity';
    return `/${tab}`;
  };

  const navigateToView = (tab, subView = null, replace = false) => {
    toast.clearOnNavigation();
    if (tab === 'launchpad' && (!subView || subView === 'home')) {
      tab = 'home';
      subView = null;
    }
    if (tab === 'admin_users') {
      tab = 'admin';
      subView = 'users';
    } else if (tab === 'admin_servers') {
      tab = 'admin';
      subView = 'servers';
    } else if (tab === 'admin_permissions') {
      tab = 'admin';
      subView = 'permissions';
    } else if (tab === 'admin_allowlist') {
      tab = 'admin';
      subView = 'allowlist';
    } else if (tab === 'admin_logs') {
      tab = 'admin';
      subView = 'logs';
    }
    setActiveTab(tab);
    if (subView !== null) {
      setLaunchpadSubView(subView);
    }
    const targetSub = subView !== null ? subView : (tab === 'launchpad' ? launchpadSubView : null);
    const targetPath = getPathForView(tab, targetSub);
    if (router?.navigate) {
      router.navigate(targetPath, { replace });
    } else if (typeof window !== 'undefined' && window.history) {
      if (window.location.pathname !== targetPath) {
        if (replace) {
          window.history.replaceState({ tab, subView: targetSub }, '', targetPath);
        } else {
          window.history.pushState({ tab, subView: targetSub }, '', targetPath);
        }
      }
    }
  };
  const [selectedHomeGroup, setSelectedHomeGroup] = useState('');
  const [prefilledMaterial, setPrefilledMaterial] = useState('');
  const [prefilledPlant, setPrefilledPlant] = useState('');
  const [isHeaderContactOpen, setIsHeaderContactOpen] = useState(false);

  const handleMaterialActionNavigate = (action, params = {}) => {
    setPrefilledMaterial(params.material || '');
    setPrefilledPlant(params.plant || '');
    setActiveTab(action);
  };

  const isBomScreen = Boolean(
    user && (
      ['create_bom', 'bulk_create_bom', 'copy_bom', 'bulk_bom', 'change_bom', 'delete_bom', 'bom_explorer', 'validate_bom'].includes(activeTab) ||
      (activeTab === 'launchpad' && typeof launchpadSubView === 'string' && launchpadSubView.startsWith('bom'))
    )
  );

  const isOwnerOfSelectedServer = Boolean(
    user?.role === 'admin' ||
    (selectedServer && (
      !selectedServer.owner_id ||
      selectedServer.owner_id === user?.id ||
      selectedServer.assigned_by_admin ||
      selectedServer.owner_type === 'admin'
    ))
  );
  const currentPermittedApps = isOwnerOfSelectedServer
    ? ALL_BOM_APPS
    : normalizePermissions(selectedServer?.permissions || []);
  const activeAppKey = getAppKeyForAction(activeTab);
  const hasAppAccess = !activeAppKey || user?.role === 'admin' || currentPermittedApps.includes(activeAppKey);
  // Access Denied guards only apply once a server is selected. With no server,
  // the "Add a SAP server" card or the "Select a SAP server" alert is shown instead.
  const showServerAccessGuards = Boolean(selectedServer);

  // Logout confirmation modal state
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);
  const [hasInterruptionRisk, setHasInterruptionRisk] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  const [isSessionDropdownOpen, setIsSessionDropdownOpen] = useState(false);
  const [isSwitchingSession, setIsSwitchingSession] = useState(false);
  const sessionDropdownRef = useRef(null);
  const userMenuRef = useRef(null);
  const serverChipRef = useRef(null);
  const userMenuHoverTimeoutRef = useRef(null);
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const [isServerChipExpanded, setIsServerChipExpanded] = useState(false);
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState(false);
  const [isOnboardingModalOpen, setIsOnboardingModalOpen] = useState(false);
  const [hasDismissedOnboarding, setHasDismissedOnboarding] = useState(() => {
    try {
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem('rexa_dismissed_server_onboarding') === 'true';
    } catch {
      return false;
    }
  });
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);

  // Global Ctrl+K / Cmd+K listener and rexa:open-command-palette event listener
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen(prev => !prev);
      }
    };
    const handleOpenCommandPalette = () => {
      setIsCommandPaletteOpen(true);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('rexa:open-command-palette', handleOpenCommandPalette);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('rexa:open-command-palette', handleOpenCommandPalette);
    };
  }, []);

  const handleUserMenuMouseEnter = () => {
    if (userMenuHoverTimeoutRef.current) clearTimeout(userMenuHoverTimeoutRef.current);
    userMenuHoverTimeoutRef.current = setTimeout(() => {
      setIsUserMenuOpen(true);
    }, 150);
  };

  const handleUserMenuMouseLeave = () => {
    if (userMenuHoverTimeoutRef.current) clearTimeout(userMenuHoverTimeoutRef.current);
    userMenuHoverTimeoutRef.current = setTimeout(() => {
      setIsUserMenuOpen(false);
    }, 200);
  };

  const handleUserMenuFocus = () => {
    setIsUserMenuOpen(true);
  };

  const showToast = (message, type = 'success') => {
    if (type === 'error') toast.error(message);
    else if (type === 'warning') toast.warning(message);
    else if (type === 'info') toast.info(message);
    else toast.success(message);
  };

  const [sapSession, setSapSession] = useState({
    connected: false,
    status: 'CHECKING',
    message: 'Checking SAP connection...',
    system: '',
    client: '',
    user: '',
    selectedUser: '',
    selectedSessionId: null,
    sessions: []
  });

  // Close session dropdown & user profile menu when clicking outside or pressing Escape
  useEffect(() => {
    function handleClickOutside(event) {
      if (sessionDropdownRef.current && !sessionDropdownRef.current.contains(event.target)) {
        setIsSessionDropdownOpen(false);
      }
      if (userMenuRef.current && !userMenuRef.current.contains(event.target)) {
        setIsUserMenuOpen(false);
      }
      if (serverChipRef.current && !serverChipRef.current.contains(event.target)) {
        setIsServerChipExpanded(false);
      }
    }

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setIsUserMenuOpen(false);
        setIsSessionDropdownOpen(false);
        setIsServerChipExpanded(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // URL Synchronization & Deep Link Routing (supports /home, /products, /admin, deep links & popstate)
  useEffect(() => {
    function handleLocationChange() {
      if (typeof window === 'undefined') return;
      const path = normalizePath(window.location.pathname);
      const hash = (window.location.hash || '').toLowerCase();

      // Check legacy redirects
      const redirect = resolveLegacyRedirect(path);
      if (redirect) {
        if (window.history && window.history.replaceState) {
          window.history.replaceState({ path: redirect }, '', redirect);
        }
      }

      if (path === '/products/bom/create/single' || path === '/create_bom' || hash === '#create_bom') {
        setActiveTab('create_bom');
        return;
      }
      if (path === '/products/bom/create/bulk' || path === '/bulk_create_bom' || hash === '#bulk_create_bom') {
        setActiveTab('bulk_create_bom');
        return;
      }
      if (path === '/products/bom/copy/single' || path === '/copy_bom' || hash === '#copy_bom') {
        setActiveTab('copy_bom');
        return;
      }
      if (path === '/products/bom/copy/bulk' || path === '/bulk_bom' || hash === '#bulk_bom') {
        setActiveTab('bulk_bom');
        return;
      }
      if (path === '/products/bom/change/single' || path === '/products/bom/change' || path === '/change_bom' || hash === '#change_bom') {
        setActiveTab('change_bom');
        return;
      }
      if (path === '/products/bom/display' || path === '/bom_explorer' || hash === '#bom_explorer') {
        setActiveTab('bom_explorer');
        return;
      }
      if (path === '/products/bom/validate' || path === '/validate_bom' || hash === '#validate_bom') {
        setActiveTab('validate_bom');
        return;
      }
      if (path === '/products/bom/delete' || path === '/delete_bom' || hash === '#delete_bom') {
        setActiveTab('delete_bom');
        return;
      }
      if (path === '/my-servers' || hash === '#my-servers') {
        setActiveTab('my_servers');
        return;
      }
      if (path === '/my-activity') {
        setActiveTab('my_activity');
        return;
      }
      if (path.startsWith('/admin') || hash === '#admin') {
        if (user && user.role !== 'admin') {
          setActiveTab('access_denied');
        } else {
          setActiveTab('admin');
        }
        return;
      }
      if (path === '/products/bom' || path === '/bom' || hash === '#bom') {
        setActiveTab('launchpad');
        setLaunchpadSubView('bom_operations');
        return;
      }
      if (path === '/products/bom/create') {
        setActiveTab('launchpad');
        setLaunchpadSubView('bom_create_operations');
        return;
      }
      if (path === '/products/bom/copy') {
        setActiveTab('launchpad');
        setLaunchpadSubView('bom_copy_operations');
        return;
      }
      if (path === '/products' || path === '/launchpad' || hash === '#products' || hash === '#launchpad') {
        setActiveTab('home');
        setLaunchpadSubView(null);
        if (typeof window !== 'undefined' && window.location.pathname !== '/home') {
          window.history.replaceState({ activeTab: 'home' }, '', '/home');
        }
        return;
      }
      if (path === '/home' || hash === '#home') {
        setActiveTab('home');
        return;
      }
      if (path === '/about') {
        setActiveTab('home');
        return;
      }
      if (path === '/contact') {
        setActiveTab('home');
        setIsHeaderContactOpen(true);
        return;
      }
      if (isAuthRoute(path)) {
        return;
      }
      if (path === '/dev/design-system') {
        if (import.meta.env.DEV) {
          setActiveTab('dev_design_system');
        } else {
          setActiveTab('not_found');
        }
        return;
      }

      // Default root path: map to /home if user is logged in
      if (path === '/' || path === '') {
        if (user) {
          setActiveTab('home');
          if (window.history && window.history.replaceState && window.location.pathname !== '/home') {
            window.history.replaceState({ tab: 'home' }, '', '/home');
          }
        }
        return;
      }

      // If not recognized: 404
      setActiveTab('not_found');
    }

    window.addEventListener('popstate', handleLocationChange);
    handleLocationChange();

    return () => {
      window.removeEventListener('popstate', handleLocationChange);
    };
  }, [user, router?.pathname]);

  // Reset main content scroll on view/route change
  useEffect(() => {
    const mainEl = document.querySelector(".sap-assistant-layout") || document.querySelector("main");
    if (mainEl) {
      mainEl.scrollTop = 0;
    }
  }, [activeTab, launchpadSubView, router?.pathname]);

  // Auth guard & redirect handler
  useEffect(() => {
    if (isCheckingAuth) return;

    const currentPath = normalizePath(window.location.pathname);

    // 1. Root path '/': /home if logged in, otherwise /signin
    if (currentPath === '/' || currentPath === '') {
      if (user) {
        if (router?.navigate) {
          router.navigate('/home', { replace: true });
        }
      } else {
        if (router?.navigate) {
          router.navigate('/signin', { replace: true });
        }
      }
      return;
    }

    // 2. Unauthenticated user
    if (!user) {
      // If already on /signin, ensure no query string exists
      if (currentPath === '/signin') {
        if (typeof window !== 'undefined' && window.location.search) {
          const sp = new URLSearchParams(window.location.search);
          const rTo = sp.get('returnTo');
          if (rTo && isInternalPath(rTo) && !isAuthRoute(rTo)) {
            saveIntendedPath(rTo);
          }
          if (router?.navigate) {
            router.navigate('/signin', { replace: true });
          } else {
            window.history.replaceState({}, '', '/signin');
          }
        }
        return;
      }

      // If on other auth route (e.g. /forgot-password), ensure clean URL
      if (isAuthRoute(currentPath)) {
        if (typeof window !== 'undefined' && window.location.search) {
          if (router?.navigate) {
            router.navigate(currentPath, { replace: true });
          } else {
            window.history.replaceState({}, '', currentPath);
          }
        }
        return;
      }

      // If on an unknown route, show 404 page (do not redirect to /signin)
      if (!isKnownRoute(currentPath)) {
        setActiveTab('not_found');
        return;
      }

      // Protected route: save intended path and redirect to clean /signin
      // Rule: Not logged in on a protected page → redirect to /signin (use replace, so Back doesn't loop)
      if (isProtectedRoute(currentPath)) {
        saveIntendedPath(currentPath);
        if (router?.navigate) {
          router.navigate('/signin', { replace: true });
        }
        return;
      }

      return;
    }

    // 3. Authenticated user landing on /signin or other auth page
    // Rule: Logged in on /signin → redirect to the home/default page
    if (isAuthRoute(currentPath)) {
      if (router?.navigate) {
        router.navigate('/home', { replace: true });
      }
      return;
    }

    // 4. Authenticated user on unknown route
    // Rule: Unknown URLs → 404 page
    if (!isKnownRoute(currentPath)) {
      setActiveTab('not_found');
      return;
    }
  }, [user, isCheckingAuth, router, router?.pathname]);

  // Verify active session on initial mount
  useEffect(() => {
    async function verifyAuth() {
      try {
        const config = await getAuthConfig();
        setAuthConfig(config);

        const sessionData = await checkSession();
        if (sessionData.authenticated && sessionData.user) {
          setUser(sessionData.user);
        }
      } catch {
        setUser(null);
      } finally {
        setIsCheckingAuth(false);
      }
    }

    verifyAuth();
  }, []);

  // Load available SAP servers for the current authenticated user
  const loadServers = useCallback(async () => {
    if (!user) {
      setAvailableServers([]);
      setSelectedServer(null);
      setSelectedServerHeader(null);
      setIsLoadingServers(false);
      setServerListLoaded(false);
      setServerLoadError(null);
      return;
    }

    setIsLoadingServers(true);
    setServerLoadError(null);
    setServerListLoaded(false);
    try {
      const servers = await getAvailableServers();
      const list = Array.isArray(servers) ? servers : [];
      setAvailableServers(list);
      setServerListLoaded(true);
      setServerLoadError(null);

      if (list.length > 0) {
        const activeList = list.filter((s) => !s.is_disabled && s.is_active !== false);
        // Selection precedence:
        // 1. the id saved in sessionStorage for this tab (only if it is still in the active list)
        // 2. otherwise the user's default active server
        // 3. otherwise the first active server (or first returned server if all disabled)
        let targetServer = null;
        try {
          const savedTabServerId = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null;
          if (savedTabServerId) {
            targetServer = activeList.find((s) => s.id === savedTabServerId) || list.find((s) => s.id === savedTabServerId && !s.is_disabled);
          }
        } catch (_) {}

        if (!targetServer) {
          targetServer = activeList.find((s) => s.is_default) || activeList[0] || list[0];
        }

        if (targetServer) {
          setSelectedServer(targetServer);
          setSelectedServerHeader(targetServer.id);
          setCurrentSystem(targetServer.environment || 'DEV');
          try {
            sessionStorage.setItem('selected_server_id', targetServer.id);
          } catch (_) {}
        } else {
          setSelectedServer(null);
          setSelectedServerHeader(null);
        }
      } else {
        setSelectedServer(null);
        setSelectedServerHeader(null);
        try {
          sessionStorage.removeItem('selected_server_id');
        } catch (_) {}

        // Stage 4: Show onboarding popup ONLY when server list has finished loading successfully AND user owns 0 servers AND hasn't dismissed it in this session
        const isDismissed = (() => {
          try {
            return typeof sessionStorage !== 'undefined' && sessionStorage.getItem('rexa_dismissed_server_onboarding') === 'true';
          } catch {
            return false;
          }
        })();
        if (!isDismissed && !user.must_change_password) {
          setIsOnboardingModalOpen(true);
        }
      }
    } catch (err) {
      console.error('Failed to load permitted servers for user:', err);
      setServerLoadError(err.message || 'Failed to load servers');
      setServerListLoaded(false);
      // While list is loading or if loading fails, do NOT show onboarding popup
    } finally {
      setIsLoadingServers(false);
    }
  }, [user]);

  useEffect(() => {
    if (isCheckingAuth) {
      return;
    }
    loadServers();
  }, [user, isCheckingAuth, loadServers]);

  // Load enabled modules whenever selected server changes (Admin always sees all registered modules)
  useEffect(() => {
    if (user?.role === 'admin') {
      // Admin bypass: always sees all registered modules independent of server existence
      const allKeys = MODULE_REGISTRY.map((m) => m.key);
      setEnabledModules(allKeys);
      return;
    }

    if (!selectedServer?.id) {
      setEnabledModules([]);
      return;
    }

    async function loadModules() {
      try {
        const modules = await getServerModules(selectedServer.id);
        setEnabledModules(modules || []);
      } catch (err) {
        console.error('Failed to load server modules:', err);
        setEnabledModules([]);
      }
    }

    loadModules();
  }, [selectedServer?.id, user?.role]);

  const handleServerChange = (serverId, serverList = availableServers) => {
    toast.clearAll();
    const list = Array.isArray(serverList) && serverList.length > 0 ? serverList : availableServers;
    const chosen = list.find((s) => s.id === serverId) || (typeof serverId === 'object' && serverId !== null ? serverId : null);
    if (chosen) {
      setSelectedServer(chosen);
      setSelectedServerHeader(chosen.id);
      setCurrentSystem(chosen.environment || 'DEV');
      setSelectedHomeGroup('');
      setSapSession({
        connected: false,
        status: 'CHECKING',
        message: 'Checking connection...',
        system: chosen.environment || 'DEV',
        client: chosen.client || '',
        user: chosen.sap_username || '',
        selectedUser: chosen.sap_username || '',
        selectedSessionId: null,
        sessions: []
      });
    }
  };

  const refreshServersAndAutoSelect = useCallback(async (savedServer = null) => {
    try {
      const servers = await getAvailableServers();
      const list = Array.isArray(servers) ? servers : [];
      setAvailableServers(list);
      setServerListLoaded(true);
      setServerLoadError(null);

      // Auto-select in this tab if none is selected, or fall back cleanly if current server was revoked/deleted
      if (list.length > 0) {
        const activeList = list.filter((s) => !s.is_disabled && s.is_active !== false);
        let targetId = savedServer?.id;
        if (!targetId && selectedServer?.id && activeList.some((s) => s.id === selectedServer.id)) {
          targetId = selectedServer.id;
        }
        if (!targetId) {
          try {
            const savedTabServerId = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('selected_server_id') : null;
            if (savedTabServerId && activeList.some((s) => s.id === savedTabServerId)) {
              targetId = savedTabServerId;
            }
          } catch (_) {}
        }
        if (!targetId) {
          targetId = activeList.find((s) => s.is_default)?.id || activeList[0]?.id || list[0]?.id;
        }
        if (targetId) {
          handleServerChange(targetId, list);
          try {
            sessionStorage.setItem('selected_server_id', targetId);
          } catch (_) {}
        } else {
          setSelectedServer(null);
          setSelectedServerHeader(null);
          try {
            sessionStorage.removeItem('selected_server_id');
          } catch (_) {}
        }
      } else {
        setSelectedServer(null);
        setSelectedServerHeader(null);
        try {
          sessionStorage.removeItem('selected_server_id');
        } catch (_) {}
      }
      return list;
    } catch (err) {
      console.error('[App] Failed to refresh servers:', err);
      return [];
    }
  }, [selectedServer?.id]);

  const handleLoginSuccess = (userData) => {
    toast.clearAll();
    try {
      localStorage.removeItem('rexa_sidebar_expanded_groups');
    } catch {}
    try {
      sessionStorage.removeItem('rexa_dismissed_server_onboarding');
    } catch {}
    setHasDismissedOnboarding(false);
    setServerListLoaded(false);
    setServerLoadError(null);
    setSapSession({
      connected: false,
      status: 'CHECKING',
      message: 'Checking connection...',
      system: '',
      client: '',
      user: '',
      selectedUser: '',
      selectedSessionId: null,
      sessions: []
    });
    setUser(userData);
    setSelectedHomeGroup('');
    const savedId = typeof localStorage !== 'undefined' ? localStorage.getItem('selected_server_id') : null;
    if (savedId) prefetchPlants(savedId);

    // Retrieve and clear saved intended destination from client memory / sessionStorage
    let destination = popIntendedPath();
    if (!destination && typeof window !== 'undefined') {
      const query = new URLSearchParams(window.location.search);
      const returnTo = query.get('returnTo');
      if (returnTo && isInternalPath(returnTo) && !isAuthRoute(returnTo)) {
        destination = returnTo;
      }
    }

    if (!destination || !isInternalPath(destination) || isAuthRoute(destination)) {
      destination = ROUTE_IDS.HOME;
    }

    if (router?.navigate) {
      router.navigate(destination, { replace: true });
    }
  };

  // Session really ended (the backend could not renew it): sign out cleanly with a clear message,
  // instead of every page failing with "Request failed with status code 401".
  const sessionExpiredHandledRef = useRef(false);
  useEffect(() => {
    const onSessionExpired = async () => {
      if (!user || sessionExpiredHandledRef.current) return;
      sessionExpiredHandledRef.current = true;
      try {
        await handleLogout();
        toast.info('Your session has expired. Please sign in again.', { title: 'Signed out' });
      } finally {
        sessionExpiredHandledRef.current = false;
      }
    };
    window.addEventListener('auth:session-expired', onSessionExpired);
    return () => window.removeEventListener('auth:session-expired', onSessionExpired);
  }, [user]);

  const handleLogout = async () => {
    toast.clearAll();
    try {
      localStorage.removeItem('rexa_sidebar_expanded_groups');
    } catch {}
    try {
      clearIntendedPath();
    } catch {}
    try {
      await logoutUser();
    } catch {
      // Ignore network errors during logout
    } finally {
      toast.clearAll();
      try {
        sessionStorage.removeItem('rexa_dismissed_server_onboarding');
      } catch {}
      setHasDismissedOnboarding(false);
      setServerListLoaded(false);
      setServerLoadError(null);
      setIsOnboardingModalOpen(false);
      setUser(null);
      setAvailableServers([]);
      setSelectedServer(null);
      setActiveTab('launchpad');
      setLaunchpadSubView('home');
      setSelectedHomeGroup('');
      if (router?.navigate) {
        router.navigate(ROUTE_IDS.SIGN_IN, { replace: true });
      }
    }
  };

  const handleOpenLogoutModal = () => {
    const risk = Boolean(isSwitchingSession || activityTracker.hasRunningOrPending());
    setHasInterruptionRisk(risk);
    setIsLogoutModalOpen(true);
  };

  const handleCloseLogoutModal = () => {
    if (isLoggingOut) return;
    setIsLogoutModalOpen(false);
  };

  const handleConfirmLogout = async () => {
    setIsLoggingOut(true);
    try {
      await handleLogout();
    } finally {
      setIsLoggingOut(false);
      setIsLogoutModalOpen(false);
    }
  };

  // Live risk sync when logout modal is open
  useEffect(() => {
    if (!isLogoutModalOpen) return;

    const updateRisk = () => {
      const risk = Boolean(isSwitchingSession || activityTracker.hasRunningOrPending());
      setHasInterruptionRisk(risk);
    };

    updateRisk();
    const unsubscribe = activityTracker.subscribe(updateRisk);

    return () => {
      unsubscribe();
    };
  }, [isLogoutModalOpen, isSwitchingSession]);

  const handleSelectSession = async (sessionId) => {
    if (!sessionId || isSwitchingSession) return;
    setIsSwitchingSession(true);
    try {
      const res = await selectSapSession(sessionId);
      if (res.success) {
        if (res.health) {
          setSapSession(res.health);
        } else {
          setSapSession((prev) => ({
            ...prev,
            selectedSessionId: res.selectedSessionId,
            selectedUser: res.selectedUser,
            user: res.selectedUser,
            connected: true,
            status: 'CONNECTED',
            code: 'CONNECTED'
          }));
        }
        setIsSessionDropdownOpen(false);
      }
    } catch (err) {
      console.error('Failed to select SAP session:', err);
    } finally {
      setIsSwitchingSession(false);
    }
  };

  // SAP Server Health & Session monitoring: Polls /api/sap/session-status every ~30s with ±20% jitter (24-36s)
  useEffect(() => {
    if (!user) return;

    // If user has no permitted servers, do not poll SAP status or sessions
    if (!availableServers || availableServers.length === 0) {
      if (serverListLoaded) {
        setSapSession({
          connected: false,
          status: 'NO_SERVERS',
          code: 'NO_SERVERS',
          message: 'No SAP server added',
          sessions: []
        });
      }
      return;
    }

    if (!selectedServer?.id) {
      return;
    }

    let isMounted = true;
    let timeoutId = null;
    let isPolling = false;

    const scheduleNextPoll = () => {
      if (!isMounted) return;
      if (document.hidden) return; // Pause when tab is hidden
      if (timeoutId) clearTimeout(timeoutId);
      // 30s with ±20% random jitter: 24000ms to 36000ms
      const jitterMs = Math.round(30000 * (0.8 + Math.random() * 0.4));
      timeoutId = setTimeout(pollStatus, jitterMs);
    };

    const pollStatus = async () => {
      if (isPolling || !isMounted || !selectedServer?.id) return;
      if (document.hidden) return; // Don't poll while tab is hidden
      isPolling = true;
      try {
        const data = await getSapSessionStatus(selectedServer.id);
        if (isMounted && data) {
          setSapSession(data);
        }
      } catch (err) {
        if (isMounted) {
          const resData = err?.response?.data;
          setSapSession({
            connected: false,
            status: 'SERVER_UNAVAILABLE',
            code: resData?.code || 'SAP_SERVER_UNAVAILABLE',
            message: resData?.error || resData?.message || 'The SAP server is currently unavailable. Please start/reconnect SAP and try again.',
            sessions: []
          });
        }
      } finally {
        isPolling = false;
        scheduleNextPoll();
      }
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        // Tab became visible: poll immediately if idle
        if (!isPolling) {
          pollStatus();
        }
      } else {
        // Tab hidden: clear any scheduled timeout
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    pollStatus();

    return () => {
      isMounted = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [user, selectedServer?.id, availableServers.length, serverListLoaded]);

  // Listen for global SAP unreachable broadcasts from API interceptors
  useEffect(() => {
    const handleServerStatus = (e) => {
      if (e.detail?.status === 'UNREACHABLE') {
        setSapSession((prev) => ({
          ...prev,
          connected: false,
          status: 'UNREACHABLE',
          code: e.detail?.code || 'SAP_UNREACHABLE',
          message: e.detail?.reason || 'SAP server not reachable'
        }));
      } else if (e.detail?.connected === true || e.detail?.status === 'AVAILABLE') {
        setSapSession((prev) => ({
          ...prev,
          connected: true,
          status: 'AVAILABLE',
          code: 'AVAILABLE',
          message: e.detail?.message || 'Connected',
          latencyMs: e.detail?.latencyMs || prev.latencyMs
        }));
      }
    };
    if (typeof window !== 'undefined') {
      let lastFocusRefreshAt = 0;
      const handleAccessLost = () => {
        if (user) {
          refreshServersAndAutoSelect();
        }
      };
      const handleWindowFocus = () => {
        if (!user) return;
        const now = Date.now();
        if (now - lastFocusRefreshAt < 2000) return;
        lastFocusRefreshAt = now;
        refreshServersAndAutoSelect();
      };
      window.addEventListener('sap:server-status', handleServerStatus);
      window.addEventListener('sap:server-access-lost', handleAccessLost);
      window.addEventListener('focus', handleWindowFocus);
      return () => {
        window.removeEventListener('sap:server-status', handleServerStatus);
        window.removeEventListener('sap:server-access-lost', handleAccessLost);
        window.removeEventListener('focus', handleWindowFocus);
      };
    }
  }, [user, refreshServersAndAutoSelect]);

  if (isCheckingAuth) {
    return (
      <div className="sap-login-viewport" style={{ color: 'var(--sap-shell-text)', flexDirection: 'column', gap: 16 }}>
        <span className="sap-spinner" style={{ width: 36, height: 36, borderWidth: 3 }} />
        <p style={{ fontSize: 14, opacity: 0.8 }}>Initializing session...</p>
      </div>
    );
  }

  const currentPath = normalizePath(router?.pathname || (typeof window !== 'undefined' ? window.location.pathname : ''));
  const isUnknown = !isKnownRoute(currentPath) || currentPath === '/404' || activeTab === 'not_found';

  if (!user) {
    if (isUnknown && currentPath !== '/' && !isAuthRoute(currentPath)) {
      return (
        <ToastProvider suppressBanner={true}>
          <div className="sap-login-viewport" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: 24 }}>
            <NotFoundView pathname={currentPath} />
          </div>
        </ToastProvider>
      );
    }

    return (
      <ToastProvider suppressBanner={true}>
        <Login authConfig={authConfig} onLoginSuccess={handleLoginSuccess} />
      </ToastProvider>
    );
  }

  // Stage 4: Forced password change screen when must_change_password === true (no sidebar, no top bar)
  if (user?.must_change_password) {
    return (
      <ToastProvider suppressBanner={true}>
        <ForcePasswordChange
          user={user}
          onSuccess={(updatedUser) => {
            window.scrollTo(0, 0);
            setUser((prev) => ({ ...prev, ...updatedUser, must_change_password: false }));
          }}
        />
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <div className="sap-app-root">
      {/* SAP Shell Top Header */}
      <header className="sap-shell-header sap-toolbar" style={{ height: 'var(--size-topbar-height)', minHeight: 'var(--size-topbar-height)', maxHeight: 'var(--size-topbar-height)' }}>
        <div className="sap-shell-header-left">
          <button
            type="button"
            className="rx-topbar-sidebar-toggle"
            onClick={() => {
              setIsMobileDrawerOpen((prev) => !prev);
            }}
            aria-label="Toggle navigation sidebar"
            title="Toggle navigation sidebar"
          >
            <Menu size={18} strokeWidth={2} />
          </button>
          <Link
            to={ROUTE_IDS.HOME}
            className="sap-brand"
            style={{ textDecoration: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center' }}
            title="RexaEdge - Return to Home"
            aria-label="RexaEdge - Return to Home"
          >
            <div className="sap-brand-logo-container" title="RexaEdge">
              <img src={rexaEdgeFullColourLogo} alt="RexaEdge" className="sap-brand-logo-img" />
            </div>
          </Link>
        </div>

        {/* Desktop actions and user badge */}
        <div className="sap-shell-actions">
          {/* Quick Search / Command Palette */}
          <button
            type="button"
            className="rx-topbar-search-btn"
            onClick={() => setIsCommandPaletteOpen(true)}
            title="Quick search operations and modules (Ctrl+K)"
            aria-label="Quick search operations and modules"
          >
            <Search size={16} />
            <span className="rx-topbar-search-text">Search...</span>
            <kbd className="rx-topbar-search-kbd">Ctrl K</kbd>
          </button>

          {/* 1. Admin button (pill, only visible for admin users) */}
          

          {/* Compact Server Chip (status dot + server name/selector + divider + env badge) */}
          {(() => {
            const hasNoServers = serverListLoaded && availableServers.length === 0;
            const isConnected = Boolean(sapSession.connected);
            const isChecking = !hasNoServers && !isConnected && (sapSession.status === 'CHECKING' || !selectedServer);
            const dotClass = hasNoServers
              ? 'dot-neutral'
              : isConnected
              ? 'dot-connected'
              : isChecking
              ? 'dot-checking'
              : 'dot-disconnected';

            const serverName = selectedServer?.name || 'SAP Server';
            const currentServerType = selectedServer?.type || selectedServer?.environment;
            const envText = currentServerType ? formatEnvironment(currentServerType) : '';
            const isCurrentProd = currentServerType && /^(prod|production)$/i.test(String(currentServerType).trim());
            const isCurrentSandbox = currentServerType && /sandbox/i.test(String(currentServerType).trim());
            const envBadgeClass = isCurrentProd
              ? 'rx-server-env-prod'
              : isCurrentSandbox
              ? 'rx-server-env-sandbox'
              : 'rx-server-env-neutral';

            let tooltipDetail;
            let statusWord = 'disconnected';
            if (hasNoServers) {
              tooltipDetail = 'No SAP server added';
              statusWord = 'not configured';
            } else if (isConnected) {
              statusWord = 'connected';
              tooltipDetail = `Connected to ${serverName}${sapSession.latencyMs ? ` (${sapSession.latencyMs}ms)` : ' (< 50ms)'}`;
            } else if (isChecking) {
              statusWord = 'checking';
              tooltipDetail = 'Checking connection...';
            } else {
              const code = sapSession?.code || '';
              const msg = String(sapSession?.message || '');
              if (code === 'SERVER_DISABLED' || /disabled/i.test(msg)) {
                tooltipDetail = `${serverName}: Disabled by administrator`;
              } else if (
                code === 'HOST_NOT_ALLOWED' ||
                code === 'ALLOWLIST_EMPTY' ||
                code === 'DNS_REBINDING_REFUSED' ||
                code === 'DNS_RESOLUTION_FAILED' ||
                /allowlist|rebinding|forbidden internal address/i.test(msg)
              ) {
                tooltipDetail = `${serverName}: Host not allowlisted`;
              } else if (
                code === 'SAP_LOGIN_FAILED' ||
                code === 'RFC_LOGON_FAILURE' ||
                code === 'NO_CREDENTIALS' ||
                code === 'DECRYPT_FAILED' ||
                /credentials|logon|sign in|password/i.test(msg)
              ) {
                tooltipDetail = `${serverName}: Login failed`;
              } else if (
                code === 'RFC_CALL_TIMEOUT' ||
                code === 'ETIMEDOUT' ||
                code === 'TIMEOUT' ||
                /timed out|timeout/i.test(msg)
              ) {
                tooltipDetail = `${serverName}: Connection timed out`;
              } else {
                tooltipDetail = `${serverName}: SAP server not reachable`;
              }
            }

            const assignedSuffix = selectedServer?.assigned_by_admin ? ', Assigned by admin' : '';
            const runsAsUser = selectedServer?.runs_as_sap_user || (selectedServer?.assigned_by_admin ? selectedServer?.sap_username : null);
            const runsAsSuffix = runsAsUser ? ` — Runs as SAP user ${runsAsUser}` : '';
            const chipAriaLabel = hasNoServers
              ? 'No SAP server added'
              : `SAP server ${serverName}${envText ? `, ${envText}` : ''}${assignedSuffix}, ${statusWord}`;
            const chipTitle = hasNoServers ? tooltipDetail : `${chipAriaLabel} (${tooltipDetail})${runsAsSuffix}`;

            if (availableServers.length === 1) {
              return (
                <button
                  type="button"
                  ref={serverChipRef}
                  className={`rx-server-chip rx-server-chip-clickable sap-system-select-wrapper sap-connection-dot-container${isServerChipExpanded ? ' is-expanded' : ''}`}
                  aria-label={chipAriaLabel}
                  title={chipTitle}
                  aria-expanded={isServerChipExpanded || undefined}
                  onClick={() => {
                    if (typeof window !== 'undefined' && window.innerWidth < 640 && !isServerChipExpanded) {
                      setIsServerChipExpanded(true);
                      return;
                    }
                    setIsServerChipExpanded(false);
                    navigateToView('my_servers');
                  }}
                >
                  <span className={`sap-connection-dot ${dotClass}`} aria-hidden="true" />
                  <span className="rx-server-chip-name sap-system-static-name">{selectedServer?.name}</span>
                  {selectedServer?.assigned_by_admin && (
                    <span className="rx-srv-chip-assigned" data-testid="topbar-assigned-badge">
                      Assigned by admin
                    </span>
                  )}
                  {currentServerType && <span className="rx-server-chip-divider" aria-hidden="true" />}
                  {currentServerType && (
                    <span data-testid="server-environment-badge" className={`rx-server-env-badge ${envBadgeClass}`}>
                      {envText}
                    </span>
                  )}
                </button>
              );
            }

            if (availableServers.length > 1) {
              return (
                <div
                  ref={serverChipRef}
                  className={`rx-server-chip sap-system-select-wrapper sap-connection-dot-container${isServerChipExpanded ? ' is-expanded' : ''}`}
                  role="status"
                  aria-label={chipAriaLabel}
                  title={chipTitle}
                  onClick={(e) => {
                    if (e.target?.tagName !== 'SELECT' && typeof window !== 'undefined' && window.innerWidth < 640) {
                      setIsServerChipExpanded((prev) => !prev);
                    }
                  }}
                >
                  <span className={`sap-connection-dot ${dotClass}`} aria-hidden="true" />
                  <select
                    value={selectedServer?.id || ''}
                    onChange={(e) => {
                      handleServerChange(e.target.value);
                      setIsServerChipExpanded(false);
                    }}
                    className="sap-system-select rx-server-chip-select"
                    aria-label="Select SAP Server"
                  >
                    {availableServers.map((srv) => {
                      const srvType = srv.type || srv.environment;
                      return (
                        <option key={srv.id} value={srv.id}>
                          {srv.name}{srvType ? ` (${formatEnvironment(srvType)})` : ''}{srv.assigned_by_admin ? ' - Assigned by admin' : ''}
                        </option>
                      );
                    })}
                  </select>
                  {currentServerType && <span className="rx-server-chip-divider" aria-hidden="true" />}
                  {currentServerType && (
                    <span data-testid="server-environment-badge" className={`rx-server-env-badge ${envBadgeClass}`}>
                      {envText}
                    </span>
                  )}
                </div>
              );
            }

            if (isLoadingServers) {
              return (
                <div ref={serverChipRef} className="rx-server-chip sap-system-select-wrapper sap-connection-dot-container" role="status" aria-label="Loading SAP servers">
                  <span className={`sap-connection-dot ${dotClass}`} aria-hidden="true" />
                  <span className="rx-server-chip-muted">Loading servers...</span>
                </div>
              );
            }

            if (serverLoadError) {
              return (
                <div ref={serverChipRef} className="rx-server-chip sap-system-select-wrapper sap-connection-dot-container" role="status" aria-label={chipAriaLabel} title={serverLoadError}>
                  <span className={`sap-connection-dot ${dotClass}`} aria-hidden="true" />
                  <span className="rx-server-chip-error">Failed to load servers</span>
                  <span className="rx-server-chip-divider" aria-hidden="true" />
                  <button type="button" className="rx-server-chip-retry" onClick={() => loadServers()}>
                    Retry
                  </button>
                </div>
              );
            }

            return (
              <div ref={serverChipRef} className="rx-server-chip rx-server-chip-empty sap-system-select-wrapper sap-connection-dot-container" role="status" aria-label={chipAriaLabel} title={chipTitle}>
                <span className={`sap-connection-dot ${dotClass}`} aria-hidden="true" />
                <button
                  type="button"
                  data-testid="add-server-empty-btn"
                  className="rx-server-chip-add-btn"
                  onClick={() => setIsOnboardingModalOpen(true)}
                >
                  Add a SAP server to continue
                </button>
              </div>
            );
          })()}

          {/* User profile avatar */}
          <div
            className="sap-user-menu-wrapper"
            ref={userMenuRef}
          >
            <button
              type="button"
              className={`sap-user-avatar-btn rx-topbar-avatar ${isUserMenuOpen ? 'active' : ''}`}
              onClick={() => setIsUserMenuOpen((prev) => !prev)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setIsUserMenuOpen((prev) => !prev);
                } else if (e.key === 'Escape') {
                  setIsUserMenuOpen(false);
                }
              }}
              title={user.email}
              aria-label="Account menu"
              aria-expanded={isUserMenuOpen}
              aria-haspopup="menu"
            >
              {user.email ? user.email.charAt(0).toUpperCase() : 'A'}
            </button>

            {isUserMenuOpen && (
              <div className="sap-user-dropdown-menu" role="menu">
                <div className="sap-user-dropdown-header">
                  <div className="sap-user-dropdown-email" title={user.email} style={{ fontWeight: 500, color: 'var(--color-navy-900)' }}>
                    {user.email}
                  </div>
                  {user.role ? (
                    <span
                      className={`sap-role-badge ${String(user.role).toLowerCase() === 'admin' ? 'sap-role-badge-admin' : 'sap-role-badge-user'}`}
                      style={{ flexShrink: 0, fontSize: 11 }}
                    >
                      {String(user.role).toLowerCase() === 'admin' && <ShieldCheck size={12} />}
                      {String(user.role).toLowerCase() === 'admin' ? 'Admin' : (user.role === 'user' ? 'User' : user.role)}
                    </span>
                  ) : null}
                </div>

                {/* Multi-Session Capability Preserved */}
                {sapSession.sessions && sapSession.sessions.length > 0 && (
                  <div style={{ padding: '8px 14px', background: 'var(--color-surface)', borderBottom: '1px solid var(--sap-border)' }}>
                    <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--sap-text-muted)', marginBottom: 6 }}>
                      Active SAP Sessions ({sapSession.sessions.length})
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {sapSession.sessions.map((sess) => {
                        const isSelected = sess.id === sapSession.selectedSessionId || sess.selected;
                        return (
                          <button
                            key={sess.id}
                            type="button"
                            onClick={() => handleSelectSession(sess.id)}
                            disabled={isSwitchingSession}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '5px 8px',
                              fontSize: '12px',
                              borderRadius: '4px',
                              border: isSelected ? '1px solid var(--sap-primary)' : '1px solid var(--sap-border)',
                              background: isSelected ? 'var(--color-blue-50)' : 'var(--color-surface)',
                              cursor: 'pointer',
                              color: isSelected ? 'var(--sap-primary)' : 'var(--sap-text-body)',
                              fontWeight: isSelected ? 600 : 400,
                              textAlign: 'left'
                            }}
                          >
                            <span>{sess.user} ({sess.system}/{sess.client})</span>
                            {isSelected ? (
                              <span style={{ fontSize: '10px', color: 'var(--color-success)', fontWeight: 700 }}>Active</span>
                            ) : (
                              <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)' }}>Select</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="sap-user-dropdown-items">
                  {user.role === 'admin' && (
                    <button
                      type="button"
                      className="sap-user-menu-item"
                      onClick={() => {
                        setIsUserMenuOpen(false);
                        if (activeTab === 'admin') {
                          navigateToView('home');
                        } else {
                          if (router?.navigate) {
                            router.navigate(ROUTE_IDS.ADMIN_USERS);
                          } else {
                            setActiveTab('admin');
                          }
                        }
                      }}
                      role="menuitem"
                    >
                      <ShieldCheck size={14} color="var(--color-blue-600)" className="sap-user-menu-icon" />
                      <span className="sap-user-menu-label">{activeTab === 'admin' ? 'Exit Administration' : 'Enterprise Administration'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="sap-user-menu-item"
                    onClick={() => {
                      setIsUserMenuOpen(false);
                      navigateToView('my_servers');
                    }}
                    role="menuitem"
                  >
                    <Server size={14} color="var(--color-blue-600)" className="sap-user-menu-icon" />
                    <span className="sap-user-menu-label">My SAP Servers</span>
                  </button>

                  <button
                    type="button"
                    className="sap-user-menu-item"
                    onClick={() => {
                      setIsUserMenuOpen(false);
                      setIsChangePasswordOpen(true);
                    }}
                    role="menuitem"
                  >
                    <KeyRound size={14} color="var(--color-blue-600)" className="sap-user-menu-icon" />
                    <span className="sap-user-menu-label">Change password</span>
                  </button>

                  <div className="sap-user-menu-divider" />

                  <button
                    type="button"
                    className="sap-user-menu-item sap-user-menu-signout"
                    onClick={() => {
                      setIsUserMenuOpen(false);
                      handleOpenLogoutModal();
                    }}
                    role="menuitem"
                  >
                    <LogOut size={14} className="sap-user-menu-icon" />
                    <span className="sap-user-menu-label">Sign out</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Mobile menu toggle button */}
        <button
          type="button"
          className="sap-mobile-menu-btn"
          onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
          aria-label={isMobileMenuOpen ? 'Close menu' : 'Open navigation menu'}
          aria-expanded={isMobileMenuOpen}
        >
          {isMobileMenuOpen ? <X size={22} /> : <Menu size={22} />}
        </button>

        {/* Mobile Dropdown Menu */}
        {isMobileMenuOpen && (
          <div className="sap-mobile-dropdown">
            <div className="sap-mobile-user-info">
              <User size={16} color="var(--sap-text-subtle)" />
              <span>Signed in as <strong>{user.email}</strong> ({user.role})</span>
              <button
                type="button"
                className="sap-btn sap-btn-secondary"
                onClick={() => {
                  setIsMobileMenuOpen(false);
                  setIsChangePasswordOpen(true);
                }}
                style={{ height: 28, fontSize: 11.5, padding: '0 10px', display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 4 }}
              >
                <KeyRound size={13} />
                <span>Change password</span>
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px' }}>
              <span style={{ fontSize: '12px', color: 'var(--sap-text-subtle)' }}>Server:</span>
              {availableServers.length > 1 ? (
                <select
                  value={selectedServer?.id || ''}
                  onChange={(e) => handleServerChange(e.target.value)}
                  className={`sap-system-select ${selectedServer?.environment === 'PROD' ? 'prod' : ''}`}
                  style={{ flex: 1 }}
                >
                  {availableServers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({formatEnvironment(s.environment)}){s.assigned_by_admin ? ' - Assigned by admin' : ''}
                    </option>
                  ))}
                </select>
              ) : (
                <span
                  style={{ fontSize: '12px', fontWeight: 600, color: 'var(--sap-shell-text)' }}
                  title={`${selectedServer?.name || ''}${selectedServer?.environment ? ` (${selectedServer.environment})` : ''}`}
                >
                  {selectedServer?.name || 'No Servers'}
                  {selectedServer?.environment && (
                    <span className="sap-system-env-tag">
                      ({formatEnvironment(selectedServer.environment)})
                    </span>
                  )}
                </span>
              )}
            </div>

            {/* Mobile Navigation Tabs */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 12px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
              <span style={{ fontSize: '12px', color: 'var(--sap-text-subtle)' }}>Applications:</span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                <button
                  type="button"
                  className={`sap-btn sap-btn-secondary ${activeTab === 'launchpad' && launchpadSubView === 'bom_operations' ? 'active' : ''}`}
                  onClick={() => {
                    navigateToView('launchpad', 'bom_operations');
                    setIsMobileMenuOpen(false);
                  }}
                  style={{ fontSize: '12px', padding: '6px' }}
                >
                  <Layers size={14} />
                  <span>BOM</span>
                </button>

                {/* Dynamic Mobile Shortcuts from Enabled Modules */}
                {MODULE_REGISTRY
                  .filter((mod) => enabledModules.includes(mod.key))
                  .flatMap((mod) => {
                    const items = [];
                    (mod.subApps || []).forEach((sa) => {
                      if (sa.children) {
                        items.push(...sa.children);
                      } else {
                        items.push(sa);
                      }
                    });
                    return items;
                  })
                  .filter((op) => hasCardPermission(op, currentPermittedApps, user?.role))
                  .map((op) => {
                    const iconMap = {
                      Search,
                      Eye,
                      Copy,
                      FileSpreadsheet,
                      ShieldCheck,
                      Trash2,
                      PlusSquare,
                      FilePlus
                    };
                    const Icon = iconMap[op.iconName] || Search;
                    return (
                      <button
                        key={op.action || op.id}
                        type="button"
                        className={`sap-btn sap-btn-secondary ${activeTab === op.action ? 'active' : ''}`}
                        onClick={() => {
                          setActiveTab(op.action);
                          setIsMobileMenuOpen(false);
                        }}
                        style={{ fontSize: '12px', padding: '6px' }}
                      >
                        <Icon size={14} />
                        <span>{op.title}</span>
                      </button>
                    );
                  })}

                {user.role === 'admin' && (
                  <button
                    type="button"
                    className={`sap-btn sap-btn-secondary ${activeTab === 'admin' ? 'active' : ''}`}
                    onClick={() => { setActiveTab('admin'); setIsMobileMenuOpen(false); }}
                    style={{ fontSize: '12px', padding: '6px', gridColumn: 'span 2', background: 'var(--sap-admin-pill-bg)', color: 'var(--sap-admin-pill-text)' }}
                  >
                    <ShieldCheck size={14} />
                    <span>Admin Panel</span>
                  </button>
                )}
              </div>
            </div>

            <button
              type="button"
              className="sap-btn sap-btn-secondary sap-mobile-action-btn"
              onClick={() => {
                setIsMobileMenuOpen(false);
                handleOpenLogoutModal();
              }}
              style={{ color: 'var(--sap-error)', borderColor: 'var(--sap-error-border)' }}
            >
              <LogOut size={16} />
              <span>Log Out</span>
            </button>
          </div>
        )}
      </header>

      {/* App Shell Body with Modern Sidebar */}
      <div className="rx-app-shell-body">
        <Sidebar
          activeView={activeTab}
          onNavigate={(target, sub) => navigateToView(target, sub)}
          userRole={user?.role}
          isOpenMobile={isMobileDrawerOpen}
          onCloseMobile={() => setIsMobileDrawerOpen(false)}
        />
        {/* Main SAP Fiori Workspace Layout */}
        <main className="sap-assistant-layout">
        <Suspense fallback={<div className="rx-route-loading" role="status" aria-live="polite"><span className="rx-spinner" aria-hidden="true" /><span>Loading…</span></div>}>
        {(activeTab === 'home' || (activeTab === 'launchpad' && (!launchpadSubView || launchpadSubView === 'home'))) && (
          <HomePage
            onExploreProducts={() => navigateToView('launchpad', 'bom_operations')}
            onOpenBom={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateHome={() => navigateToView('home')}
            onOpenContact={() => setIsHeaderContactOpen(true)}
            onManageServers={() => navigateToView('my_servers')}
            onOpenActivity={() => navigateToView('my_activity')}
            user={user}
            sapSession={sapSession}
            selectedServer={selectedServer}
            enabledModules={enabledModules}
            userRole={user?.role}
            userPermissions={currentPermittedApps}
            hasZeroServers={availableServers.length === 0 && serverListLoaded && !isLoadingServers && !serverLoadError}
            isLoading={isLoadingServers && !serverListLoaded}
            onAddServer={() => setIsOnboardingModalOpen(true)}
          />
        )}

        {activeTab === 'launchpad' && launchpadSubView && launchpadSubView !== 'home' && (!isBomScreen || availableServers.length > 0) && (
          <FioriLaunchpad
            sapSession={sapSession}
            systemKey={currentSystem}
            subView={launchpadSubView}
            onSubViewChange={(sub) => navigateToView('launchpad', sub)}
            onOpenAction={(action) => navigateToView(action)}
            onOpenActivity={() => navigateToView('my_activity')}
            onNavigateHome={() => navigateToView('home')}
            onNavigateProducts={() => navigateToView('home')}
            enabledModules={enabledModules}
            userRole={user.role}
            userPermissions={currentPermittedApps}
            selectedGroup={selectedHomeGroup}
            onSelectGroup={setSelectedHomeGroup}
            isLoading={isLoadingServers}
          />
        )}

        {/* Inline Info when a SAP server is not selected on operational pages */}
        {['create_bom', 'bulk_create_bom', 'copy_bom', 'bulk_bom', 'change_bom', 'delete_bom', 'bom_explorer', 'validate_bom'].includes(activeTab) && availableServers.length > 0 && !selectedServer && (
          <div style={{ maxWidth: 'var(--sap-layout-max-width)', margin: '16px auto 0', padding: '0 var(--page-gutter)', boxSizing: 'border-box', width: '100%' }}>
            <div
              className="rx-no-server-alert"
              role="alert"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '12px 16px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--color-blue-50)',
                border: '1px solid var(--color-blue-200)',
                color: 'var(--color-navy-900)',
                fontSize: 13,
                fontFamily: 'var(--font-sans)'
              }}
            >
              <Info size={18} style={{ color: 'var(--color-blue-700)', flexShrink: 0 }} />
              <div>
                <strong style={{ display: 'block', fontWeight: 600 }}>Select a SAP server</strong>
                <span>No SAP server is selected. Please choose a server from the top bar before performing operations.</span>
              </div>
            </div>
          </div>
        )}

        {/* Module Guard: Render AccessDeniedView for non-admins if navigating to an unenabled module */}
        {showServerAccessGuards && activeTab !== 'home' && activeTab !== 'launchpad' && activeTab !== 'admin' && activeTab !== 'not_found' && activeTab !== 'access_denied' && user?.role !== 'admin' && getModuleKeyForAction(activeTab) && !enabledModules.includes(getModuleKeyForAction(activeTab)) && (
          <AccessDeniedView
            reason={`This module is not enabled for ${selectedServer?.name || 'this server'}. Please switch to another server or contact an administrator to enable access.`}
            details={selectedServer?.name ? `Server: ${selectedServer.name}` : null}
          />
        )}

        {/* App Permission Guard: Direct URL or deep link to non-permitted app */}
        {showServerAccessGuards && activeTab !== 'home' && activeTab !== 'launchpad' && activeTab !== 'admin' && activeTab !== 'not_found' && activeTab !== 'access_denied' && !hasAppAccess && (
          <AccessDeniedView
            reason="You do not have permission to run this feature on this server. Please switch to another server or contact an administrator to request access."
            details={selectedServer?.name ? `Server: ${selectedServer.name}` : null}
          />
        )}

        {/* Dev Design System Showcase (Dev Only) */}
        {activeTab === 'dev_design_system' && (
          <DesignSystemShowcase />
        )}

        {/* 404 Route Not Found */}
        {activeTab === 'not_found' && (
          <NotFoundView pathname={router?.pathname || (typeof window !== 'undefined' ? window.location.pathname : '')} />
        )}

        {/* Admin Access Denied for Non-Admins */}
        {activeTab === 'access_denied' && (
          <AccessDeniedView reason="This section is restricted to enterprise administrators." />
        )}

        {/* My activity: the signed-in user's own audit trail */}
        {activeTab === 'my_activity' && (
          <MyActivityView onNavigateHome={() => navigateToView('home')} />
        )}

        {/* My SAP Servers View */}
        {activeTab === 'my_servers' && (
          <MyServersView
            onServerChanged={async (savedServer) => {
              await refreshServersAndAutoSelect(savedServer);
            }}
            onNavigateHome={() => navigateToView('home')}
          />
        )}

        {/* Friendly Empty State for BOM Operations when User has 0 Servers */}
        {isBomScreen && serverListLoaded && !isLoadingServers && !serverLoadError && availableServers.length === 0 && (
          <div
            className="rx-bom-no-servers-card"
            style={{
              maxWidth: '560px',
              margin: '48px auto',
              padding: '40px 24px',
              textAlign: 'center',
              backgroundColor: 'var(--color-surface)',
              borderRadius: 'var(--radius-lg)',
              border: '1px solid var(--color-border)',
              boxShadow: 'var(--shadow-sm)'
            }}
          >
            <div
              style={{
                width: '52px',
                height: '52px',
                borderRadius: '50%',
                backgroundColor: 'var(--color-blue-100)',
                color: 'var(--color-navy-900)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '16px'
              }}
            >
              <Server size={26} />
            </div>
            <h2 style={{ fontSize: '18px', fontWeight: 600, color: 'var(--color-text)', margin: '0 0 6px 0' }}>
              Add a SAP server to continue
            </h2>
            <p style={{ fontSize: '13px', color: 'var(--color-text-muted)', margin: '0 0 20px 0', lineHeight: 1.5 }}>
              You need at least one configured SAP server to view, create, or modify Bills of Materials.
            </p>
            <div style={{ display: 'inline-flex', gap: '10px', justifyContent: 'center' }}>
              <button
                type="button"
                onClick={() => setIsOnboardingModalOpen(true)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '9px 18px',
                  fontSize: '13px',
                  fontWeight: 600,
                  backgroundColor: 'var(--color-navy-900)',
                  color: 'var(--color-text-inverse)',
                  border: 'none',
                  borderRadius: 'var(--radius-md)',
                  cursor: 'pointer'
                }}
              >
                Add a SAP server
              </button>
              <button
                type="button"
                onClick={() => navigateToView('my_servers')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '9px 18px',
                  fontSize: '13px',
                  fontWeight: 600,
                  backgroundColor: 'transparent',
                  color: 'var(--color-navy-900)',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-md)',
                  cursor: 'pointer'
                }}
              >
                My Servers
              </button>
            </div>
          </div>
        )}

        {/* Normal Error State for BOM Operations when Server Loading Fails */}
        {isBomScreen && !isLoadingServers && serverLoadError && (
          <div
            className="rx-bom-server-error-card"
            style={{
              maxWidth: '560px',
              margin: '48px auto',
              padding: '32px 24px',
              textAlign: 'center',
              backgroundColor: 'var(--color-surface)',
              borderRadius: 'var(--radius-lg)',
              border: '1px solid var(--color-danger)',
              boxShadow: 'var(--shadow-sm)'
            }}
          >
            <h2 style={{ fontSize: '16px', fontWeight: 600, color: 'var(--color-danger)', margin: '0 0 8px 0' }}>
              Failed to load SAP servers
            </h2>
            <p style={{ fontSize: '13px', color: 'var(--color-text-muted)', margin: '0 0 16px 0' }}>
              {serverLoadError}
            </p>
            <button
              type="button"
              onClick={() => loadServers()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '8px 16px',
                fontSize: '13px',
                fontWeight: 600,
                backgroundColor: 'var(--color-navy-900)',
                color: 'var(--color-text-inverse)',
                border: 'none',
                borderRadius: 'var(--radius-md)',
                cursor: 'pointer'
              }}
            >
              Retry
            </button>
          </div>
        )}

        {isViewAlive('create_bom') && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('create_bom') || enabledModules.includes(getModuleKeyForAction('create_bom'))) && (
          <div style={keepAliveStyle('create_bom')}>
            <CreateBomView
              systemKey={currentSystem}
              initialMaterial={prefilledMaterial}
              initialPlant={prefilledPlant}
              onBack={() => navigateToView('launchpad', 'bom_create_operations')}
              onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
              onNavigateProducts={() => navigateToView('home')}
              onNavigateHome={() => navigateToView('home')}
              onBusyChange={(busy) => handleOperationBusyChange('create_bom', busy)}
            />
          </div>
        )}

        {activeTab === 'bulk_create_bom' && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('bulk_create_bom') || enabledModules.includes(getModuleKeyForAction('bulk_create_bom'))) && (
          <BulkCreateBomView
            systemKey={currentSystem}
            onBack={() => navigateToView('launchpad', 'bom_create_operations')}
            onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateProducts={() => navigateToView('home')}
            onNavigateHome={() => navigateToView('home')}
          />
        )}

        {isViewAlive('copy_bom') && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('copy_bom') || enabledModules.includes(getModuleKeyForAction('copy_bom'))) && (
          <div style={keepAliveStyle('copy_bom')}>
            <CopyBomView
              systemKey={currentSystem}
              initialMaterial={prefilledMaterial}
              initialPlant={prefilledPlant}
              onBack={() => navigateToView('launchpad', 'bom_copy_operations')}
              onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
              onNavigateProducts={() => navigateToView('home')}
              onNavigateHome={() => navigateToView('home')}
              onBusyChange={(busy) => handleOperationBusyChange('copy_bom', busy)}
            />
          </div>
        )}

        {activeTab === 'bulk_bom' && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('bulk_bom') || enabledModules.includes(getModuleKeyForAction('bulk_bom'))) && (
          <BulkBomView
            systemKey={currentSystem}
            onBack={() => navigateToView('launchpad', 'bom_copy_operations')}
            onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateProducts={() => navigateToView('home')}
            onNavigateHome={() => navigateToView('home')}
          />
        )}

        {isViewAlive('change_bom') && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('change_bom') || enabledModules.includes(getModuleKeyForAction('change_bom'))) && (
          <div style={keepAliveStyle('change_bom')}>
            <ChangeBomView
              systemKey={currentSystem}
              initialMaterial={prefilledMaterial}
              initialPlant={prefilledPlant}
              onBack={() => navigateToView('launchpad', 'bom_operations')}
              onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
              onNavigateProducts={() => navigateToView('home')}
              onNavigateHome={() => navigateToView('home')}
              onBusyChange={(busy) => handleOperationBusyChange('change_bom', busy)}
            />
          </div>
        )}

        {isViewAlive('delete_bom') && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('delete_bom') || enabledModules.includes(getModuleKeyForAction('delete_bom'))) && (
          <div style={keepAliveStyle('delete_bom')}>
            <DeleteBomView
              systemKey={currentSystem}
              onBack={() => navigateToView('launchpad', 'bom_operations')}
              onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
              onNavigateProducts={() => navigateToView('home')}
              onNavigateHome={() => navigateToView('home')}
              onBusyChange={(busy) => handleOperationBusyChange('delete_bom', busy)}
            />
          </div>
        )}

        {activeTab === 'bom_explorer' && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('bom_explorer') || enabledModules.includes(getModuleKeyForAction('bom_explorer'))) && (
          <BomExplorerView
            systemKey={currentSystem}
            initialMaterial={prefilledMaterial}
            initialPlant={prefilledPlant}
            onBack={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateProducts={() => navigateToView('home')}
            onNavigateHome={() => navigateToView('home')}
          />
        )}

        {activeTab === 'validate_bom' && availableServers.length > 0 && hasAppAccess && (selectedServer || user?.role !== 'admin') && (!getModuleKeyForAction('validate_bom') || enabledModules.includes(getModuleKeyForAction('validate_bom'))) && (
          <ValidateBomView
            systemKey={currentSystem}
            onBack={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateBom={() => navigateToView('launchpad', 'bom_operations')}
            onNavigateProducts={() => navigateToView('home')}
            onNavigateHome={() => navigateToView('home')}
          />
        )}

        {activeTab === 'admin' && (
          <AdminView
            currentUser={user}
            onBack={() => navigateToView('home')}
            onNavigateProducts={() => navigateToView('home')}
            onNavigateHome={() => navigateToView('home')}
          />
        )}
        </Suspense>
      </main>
      </div>

      {/* Logout Confirmation Modal */}
      <Modal
        isOpen={isLogoutModalOpen}
        onClose={handleCloseLogoutModal}
        title="Log out?"
        icon={LogOut}
        isLoading={isLoggingOut}
        maxWidth={420}
        footer={
          <>
            <button
              type="button"
              className="sap-button sap-btn sap-btn-secondary"
              onClick={handleCloseLogoutModal}
              disabled={isLoggingOut}
            >
              Cancel
            </button>
            <button
              type="button"
              className="sap-button sap-btn destructive sap-button-danger"
              onClick={handleConfirmLogout}
              disabled={isLoggingOut}
            >
              {isLoggingOut ? 'Logging out...' : 'Log out'}
            </button>
          </>
        }
      >
        <p style={{ margin: 0, fontSize: 'var(--font-size-14)', color: 'var(--sap-text-body)', lineHeight: 1.5 }}>
          Are you sure you want to log out?
        </p>

        {hasInterruptionRisk && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '10px 12px',
              marginTop: 12,
              background: 'var(--sap-warning-bg)',
              border: '1px solid var(--sap-warning-border)',
              borderRadius: 'var(--radius-md)',
              color: 'var(--sap-warning-text)',
              fontSize: 12.5,
              lineHeight: 1.4
            }}
          >
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>A running operation may be interrupted.</span>
          </div>
        )}

      </Modal>


      {/* Contact popup (opened from /contact) */}
      {/* Operations left running (or finished) on another page: one click to go back */}
      {backgroundOps.length > 0 && (
        <div className="rx-op-tray" role="status" aria-live="polite" data-testid="operation-tray">
          {backgroundOps.map((tab) => {
            const running = Boolean(busyTabs[tab]);
            return (
              <button
                key={tab}
                type="button"
                className="rx-op-tray-item"
                data-state={running ? 'running' : 'done'}
                onClick={() => navigateToView(tab)}
              >
                {running
                  ? <Loader2 size={16} className="sap-spin" aria-hidden="true" />
                  : <CheckCircle2 size={16} aria-hidden="true" />}
                <span className="rx-op-tray-text">
                  {KEEP_ALIVE_LABELS[tab]} {running ? 'is running…' : 'has finished'}
                </span>
                <span className="rx-op-tray-open">Open</span>
              </button>
            );
          })}
        </div>
      )}

      <ContactModal isOpen={isHeaderContactOpen} onClose={() => setIsHeaderContactOpen(false)} />

      {/* User Change Password Modal */}
      
      {/* Global Command Palette */}
      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        onNavigate={(item) => {
          setIsCommandPaletteOpen(false);
          if (!item) return;
          if (item.path && router?.navigate) {
            router.navigate(item.path);
          } else if (item.tab) {
            navigateToView(item.tab, item.subView || null);
          }
        }}
        userRole={user?.role}
        userPermissions={currentPermittedApps}
      />
      <PasswordModal
        isOpen={isChangePasswordOpen}
        onClose={() => setIsChangePasswordOpen(false)}
        mode="user"
        onSuccess={(msg) => showToast(msg, 'success')}
      />

      {/* Stage 4: Onboarding Add Server Modal */}
      <AddServerModal
        isOpen={isOnboardingModalOpen}
        isOnboarding={true}
        onClose={() => {
          setIsOnboardingModalOpen(false);
          setHasDismissedOnboarding(true);
          try {
            sessionStorage.setItem('rexa_dismissed_server_onboarding', 'true');
          } catch (_) {}
        }}
        onSuccess={async (newServer) => {
          setIsOnboardingModalOpen(false);
          setHasDismissedOnboarding(true);
          try {
            sessionStorage.setItem('rexa_dismissed_server_onboarding', 'true');
          } catch (_) {}
          await refreshServersAndAutoSelect(newServer);
        }}
      />
    </div>
    </ToastProvider>
  );
}

export default function App(props = {}) {
  const {
    initialActiveTab = 'home',
    initialLaunchpadSubView = 'home'
  } = props;

  let initialPath = '/home';
  if (initialActiveTab === 'launchpad') {
    if (initialLaunchpadSubView === 'bom_operations') {
      initialPath = '/products/bom';
    } else if (initialLaunchpadSubView === 'bom_create_operations') {
      initialPath = '/products/bom/create';
    } else if (initialLaunchpadSubView === 'bom_copy_operations') {
      initialPath = '/products/bom/copy';
    } else {
      initialPath = '/products';
    }
  } else if (initialActiveTab === 'admin') {
    initialPath = '/admin/users';
  } else if (initialActiveTab === 'create_bom') {
    initialPath = '/products/bom/create/single';
  } else if (initialActiveTab === 'bulk_create_bom') {
    initialPath = '/products/bom/create/bulk';
  } else if (initialActiveTab === 'copy_bom') {
    initialPath = '/products/bom/copy/single';
  } else if (initialActiveTab === 'bulk_bom') {
    initialPath = '/products/bom/copy/bulk';
  } else if (initialActiveTab === 'bom_explorer') {
    initialPath = '/products/bom/display';
  } else if (initialActiveTab === 'validate_bom') {
    initialPath = '/products/bom/validate';
  } else if (initialActiveTab === 'delete_bom') {
    initialPath = '/products/bom/delete';
  } else if (initialActiveTab === 'my_servers') {
    initialPath = '/my-servers';
  } else if (initialActiveTab === 'my_activity') {
    initialPath = '/my-activity';
  } else if (initialActiveTab && initialActiveTab !== 'home') {
    initialPath = `/${initialActiveTab}`;
  } else if (typeof window !== 'undefined' && window.location.pathname) {
    initialPath = window.location.pathname;
  }

  return (
    <RouterProvider initialPath={initialPath}>
      <AppContent {...props} />
    </RouterProvider>
  );
}
