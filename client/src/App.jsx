import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { Activity, ArrowLeft, ArrowRight, BarChart3, BookOpen, CalendarDays, CalendarPlus2, ChevronDown, ClipboardList, Clock3, Download, Gift, LayoutDashboard, ListFilter, LogOut, Plus, Upload, UserCog, UserRoundPlus, UsersRound } from 'lucide-react';
import api from './lib/api.js';
import usePickerCustomers from './hooks/usePickerCustomers.js';
import { beginRequest, isCanceled } from './lib/requestControl.js';
import { appointmentWindowFor, fetchAppointmentWindow, isInWindow } from './lib/appointmentRange.js';

import { SectionSkeleton } from './components/Skeletons.jsx';
import AccordionFilters from './components/AccordionFilters.jsx';
import MasterCallTable from './components/MasterCallTable.jsx';
import ServiceListTable from './components/ServiceListTable.jsx';
import { useStableCallback } from './hooks/useStableCallback.js';
import { monthOptions } from './utils/months.js';
import { customerListOrigin } from './utils/customerListOrigin.js';
import { buildUserTree, dueViews, followUpViews, isPastDueDate, localDateKey, masterCsvLabels, masterListQuery } from './utils/crmHelpers.js';

const UserManagementPanel = lazy(() => import('./components/UserManagementPanel.jsx'));
const CcmProfilePanel = lazy(() => import('./components/CcmProfilePanel.jsx'));
const PerformanceBoardPanel = lazy(() => import('./components/views/PerformanceBoardPanel.jsx'));
const PerformancePanel = lazy(() => import('./components/views/PerformancePanel.jsx'));
const AllocationsPanel = lazy(() => import('./components/views/AllocationsPanel.jsx'));
const ReportsPanel = lazy(() => import('./components/views/ReportsPanel.jsx'));
const ImportsPanel = lazy(() => import('./components/views/ImportsPanel.jsx'));
const AppointmentsPanel = lazy(() => import('./components/views/AppointmentsPanel.jsx'));
const MasterCallListPanel = lazy(() => import('./components/views/MasterCallListPanel.jsx'));
const CUSTOMER_PAGE_SIZE = 50;
const PERFORMANCE_CALLS_PAGE_SIZE = 25;
const CUSTOMER_NAVIGATION_ENABLED = import.meta.env.VITE_CUSTOMER_NAVIGATION_ENABLED === 'true';
const CUSTOMER_NAVIGATION_TIMEOUT_MS = 60000;
const CustomerListsPanel = lazy(() => import('./components/views/CustomerListsPanel.jsx'));
const FreeServiceCreDashboard = lazy(() => import('./components/views/FreeServiceCreDashboard.jsx'));
const CreDashboard = lazy(() => import('./components/views/CreDashboard.jsx'));
const CcmDashboard = lazy(() => import('./components/views/CcmDashboard.jsx'));
const GmDashboard = lazy(() => import('./components/views/GmDashboard.jsx'));
const OperationsDashboard = lazy(() => import('./components/views/OperationsDashboard.jsx'));
const GmTeamsPanel = lazy(() => import('./components/views/GmTeamsPanel.jsx'));
const AdminDashboard = lazy(() => import('./components/views/AdminDashboard.jsx'));
const DefaultDashboard = lazy(() => import('./components/views/DefaultDashboard.jsx'));
const CustomerProfilePage = lazy(() => import('./components/views/CustomerProfilePage.jsx'));
const CustomerActionPanel = lazy(() => import('./components/views/CustomerActionPanel.jsx'));
const DeactivationPage = lazy(() => import('./components/views/DeactivationPage.jsx'));
const WorkshopServicePerformance = lazy(() => import('./components/WorkshopServicePerformance.jsx'));

function todayDateFilters() {
  const [dateYear, dateMonth, dateDay] = localDateKey(new Date()).split('-');
  return {
    dateYear,
    dateMonth: String(Number(dateMonth)),
    dateDay: String(Number(dateDay)),
  };
}

const navItems = ['Dashboard', 'Customers', 'Follow-ups', 'Appointments', 'Allocations', 'Imports', 'Reports'];
const routeByView = {
  Dashboard: '/dashboard',
  Customers: '/customers',
  Appointments: '/appointments',
  Allocations: '/allocations',
  Imports: '/imports',
  Reports: '/reports',
  Deactivation: '/deactivation',
  'Master list': '/master-call-list',
  Performance: '/performance',
  'Performance Board': '/performance-board',
  'Workshop Performance': '/workshop-performance',
  'User Management': '/user-management',
  Operations: '/operations',
  Teams: '/teams',
  'Due 1-Year': '/customers/due-1-year',
  'Due 6-Month': '/customers/due-6-month',
  'Free Service': '/customers/free-service',
  Warranty: '/customers/warranty',
  'Follow-up Service': '/follow-ups/service',
  'Follow-up Free Service': '/follow-ups/free-service',
  'Follow-up Warranty': '/follow-ups/warranty',
  'Free-Service Import': '/free-service/import',
  'Free-Service Customer · 2 Months': '/free-service/customers/2-months',
  'Free-Service Customer · 1 Year': '/free-service/customers/1-year',
  'Free-Service Customer · 2 Years': '/free-service/customers/2-years',
  'Free-Service Follow-up · 2 Months': '/free-service/follow-ups/2-months',
  'Free-Service Follow-up · 1 Year': '/free-service/follow-ups/1-year',
  'Free-Service Follow-up · 2 Years': '/free-service/follow-ups/2-years',
};
const viewByRoute = Object.fromEntries(Object.entries(routeByView).map(([view, path]) => [path, view]));
const customerListRouteAliases = {
  '/customer/1-year': 'Due 1-Year',
  '/customer/1-year-due': 'Due 1-Year',
  '/customer/one-year-due': 'Due 1-Year',
  '/customer/due-1-year': 'Due 1-Year',
  '/customer/6-month': 'Due 6-Month',
  '/customer/6-month-due': 'Due 6-Month',
  '/customer/6-months-due': 'Due 6-Month',
  '/customer/6month-due': 'Due 6-Month',
  '/customer/due-6-month': 'Due 6-Month',
  '/customer/free-service': 'Free Service',
  '/customer/warranty': 'Warranty',
  '/customers/1-year': 'Due 1-Year',
  '/customers/1-year-due': 'Due 1-Year',
  '/customers/one-year-due': 'Due 1-Year',
  '/customers/due-1-year': 'Due 1-Year',
  '/customers/6-month': 'Due 6-Month',
  '/customers/6-month-due': 'Due 6-Month',
  '/customers/6-months-due': 'Due 6-Month',
  '/customers/6month-due': 'Due 6-Month',
  '/customers/due-6-month': 'Due 6-Month',
  '/customers/free-service': 'Free Service',
  '/customers/warranty': 'Warranty',
};

function resolveRoute(pathname) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const customerListView = customerListRouteAliases[path];
  if (customerListView) return { view: customerListView, ccmId: '' };
  const knownView = viewByRoute[path];
  if (knownView) return { view: knownView, ccmId: '' };
  const customerProfileMatch = path.match(/^\/customers\/([^/]+)$/);
  if (customerProfileMatch) {
    const customerId = (() => {
      try {
        return decodeURIComponent(customerProfileMatch[1]);
      } catch {
        return '';
      }
    })();
    return { view: 'CustomerProfile', customerId, ccmId: '' };
  }
  const monthlyDataMatch = path.match(/^\/monthly-data(?:\/([^/]+))?$/);
  if (monthlyDataMatch) {
    let ccmId = monthlyDataMatch[1] || '';
    try {
      ccmId = decodeURIComponent(ccmId);
    } catch {
      ccmId = '';
    }
    return { view: 'CcmProfile', ccmId };
  }
  return { view: viewByRoute[path] || 'Dashboard', ccmId: '' };
}

function pathForView(view, ccmId = '') {
  if (view === 'CcmProfile') return ccmId ? `/monthly-data/${encodeURIComponent(ccmId)}` : '/monthly-data';
  return routeByView[view] || routeByView.Dashboard;
}

function canAccessRoute(view, role, user, ccmId = '') {
  const teamRoles = ['CCM', 'CRE'];
  const commonRoutes = ['Dashboard'];
  if (view === 'CustomerProfile') return Boolean(user) && ['ADMIN', 'GM', 'CCM', 'CRE'].includes(role);
  if (commonRoutes.includes(view)) return true;
  if (view === 'Master list') return ['GM', ...teamRoles].includes(role);
  if (view === 'Deactivation') return ['CRE', 'CCM', 'GM'].includes(role);
  if (view === 'Customers') return teamRoles.includes(role);
  if (view === 'Appointments') return ['CCM', 'CRE', 'FREE_SERVICE_CRE'].includes(role);
  if (view === 'Allocations') return ['ADMIN', 'CCM'].includes(role);
  if (view === 'Imports') return ['ADMIN', 'GM', 'CCM'].includes(role);
  if (view === 'Reports') return ['ADMIN', 'GM', 'CCM'].includes(role);
  if (view === 'Workshop Performance') return ['ADMIN', 'GM', 'CCM'].includes(role);
  if (view === 'Performance') return ['CCM', 'CRE', 'FREE_SERVICE_CRE'].includes(role);
  if (view === 'Performance Board') return role === 'CCM';
  if (view === 'User Management') return role === 'ADMIN';
  if (view === 'Operations') return role === 'ADMIN';
  if (view === 'Teams') return role === 'GM';
  if (view in dueViews) {
    if (!teamRoles.includes(role)) return false;
    if (role !== 'CRE') return true;
    if (view === 'Free Service') return user?.freeServiceEnabled === true;
    if (view === 'Warranty') return user?.warrantyEnabled === true;
    return true;
  }
  if (view in followUpViews) {
    if (!teamRoles.includes(role)) return false;
    if (role !== 'CRE') return true;
    if (view === 'Follow-up Free Service') return user?.freeServiceEnabled === true;
    if (view === 'Follow-up Warranty') return user?.warrantyEnabled === true;
    return true;
  }
  if (view === 'Free-Service Import' || view.startsWith('Free-Service Customer ·') || view.startsWith('Free-Service Follow-up ·')) {
    return role === 'FREE_SERVICE_CRE';
  }
  if (view === 'CcmProfile') {
    return Boolean(ccmId) && (role === 'ADMIN' || role === 'GM' || (role === 'CCM' && ccmId === user?.ccmId));
  }
  return false;
}

const navIcons = {
  Dashboard: LayoutDashboard,
  Import: Upload,
  Customer: UsersRound,
  'Follow-up': Clock3,
  'Master list': ListFilter,
  Customers: UsersRound,
  'Follow-ups': Clock3,
  Appointments: CalendarDays,
  Allocations: ClipboardList,
  Imports: Upload,
  Reports: BarChart3,
  Performance: Activity,
  'Workshop Performance': Activity,
  'User Management': UserCog,
  Operations: Activity,
  Teams: UsersRound,
  'Monthly Data': ClipboardList,
  Deactivation: ClipboardList,
};

// Customer lists under the Customers accordion. `kind` selects the data source; `callSource` tags the calls and follow-ups made from it.
function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const activeRoute = resolveRoute(location.pathname);
  const activeView = activeRoute.view;
  const [loading, setLoading] = useState(true);
  const [currentUser, setCurrentUser] = useState(null);
  const currentRole = String(currentUser?.role || '').toUpperCase();
  const currentUserId = currentUser?.id ?? null;
  const [deactivationUnread, setDeactivationUnread] = useState(false);
  const [deactivationNoticeError, setDeactivationNoticeError] = useState('');
  const deactivationRequest = useRef(0);
  const refreshDeactivationUnread = useCallback(async () => {
    if (currentRole !== 'CCM' || !currentUserId) return;
    const request = ++deactivationRequest.current;
    try {
      const response = await api.get('/deactivation-tickets/unread');
      if (request === deactivationRequest.current) {
        setDeactivationUnread(response.data.unread === true);
        setDeactivationNoticeError('');
      }
    } catch (error) {
      if (request === deactivationRequest.current) setDeactivationNoticeError(error.response?.data?.message || 'Could not load deactivation notifications.');
    }
  }, [currentRole, currentUserId]);
  const markDeactivationRead = useCallback(async () => {
    if (currentRole !== 'CCM' || !currentUserId) return;
    deactivationRequest.current += 1;
    try {
      await api.post('/deactivation-tickets/read');
      await refreshDeactivationUnread();
    } catch (error) {
      setDeactivationNoticeError(error.response?.data?.message || 'Could not mark deactivation tickets as viewed.');
    }
  }, [currentRole, currentUserId, refreshDeactivationUnread]);
  useEffect(() => {
    if (currentRole !== 'CCM' || !currentUserId) return undefined;
    refreshDeactivationUnread();
    const interval = window.setInterval(refreshDeactivationUnread, 15000);
    window.addEventListener('focus', refreshDeactivationUnread);
    return () => {
      deactivationRequest.current += 1;
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshDeactivationUnread);
    };
  }, [currentRole, currentUserId, refreshDeactivationUnread]);
  useEffect(() => {
    if (currentRole === 'CCM' && activeView === 'Deactivation') markDeactivationRead();
  }, [currentRole, activeView, markDeactivationRead]);
  const [authChecked, setAuthChecked] = useState(false);
  const [sessionVersion, setSessionVersion] = useState(0);
  const [loginForm, setLoginForm] = useState({ username: '', password: '' });
  const [loginError, setLoginError] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [summary, setSummary] = useState([]);
  const [calls, setCalls] = useState([]);
  const [masterListLoading, setMasterListLoading] = useState(false);
  const [masterListLoadingMore, setMasterListLoadingMore] = useState(false);
  const [masterListPageInfo, setMasterListPageInfo] = useState({ total: 0, hasMore: false, offset: 0 });
  const [masterListError, setMasterListError] = useState('');
  const [masterListMessage, setMasterListMessage] = useState('');
  const [masterListCres, setMasterListCres] = useState([]);
  const [masterListCcms, setMasterListCcms] = useState([]);
  const [masterListFranchises, setMasterListFranchises] = useState([]);
  const [masterListWorkshops, setMasterListWorkshops] = useState([]);
  const [masterListSearch, setMasterListSearch] = useState('');
  const [masterListCreFilter, setMasterListCreFilter] = useState('');
  const [masterListDueFilter, setMasterListDueFilter] = useState('');
  const [masterListRepairFilter, setMasterListRepairFilter] = useState('');
  const [masterListContactFilter, setMasterListContactFilter] = useState('');
  const [masterDateFilters, setMasterDateFilters] = useState({});
  const [followUpDateFilters, setFollowUpDateFilters] = useState({});
  const [workshopTimeZone, setWorkshopTimeZone] = useState('Asia/Kolkata');
  const [masterListSavingId, setMasterListSavingId] = useState(null);
  const [masterEntryFormOpen, setMasterEntryFormOpen] = useState(false);
  const [masterEntrySaving, setMasterEntrySaving] = useState(false);
  const [customerProfile, setCustomerProfile] = useState(null);
  const [customerProfileVehicleId, setCustomerProfileVehicleId] = useState('');
  const [customerProfileLoading, setCustomerProfileLoading] = useState(false);
  const [customerProfileError, setCustomerProfileError] = useState('');
  const [customerProfileSaving, setCustomerProfileSaving] = useState(false);
  const [customerNavigation, setCustomerNavigation] = useState(null);
  const [customerProfileTab, setCustomerProfileTab] = useState('service');
  const [expandedServiceVisit, setExpandedServiceVisit] = useState(null);
  const [masterEntryForm, setMasterEntryForm] = useState({
    serialNo: '',
    roNumber: '',
    visitDate: '',
    closingDate: '',
    gpDate: '',
    workType: '',
    serviceStatus: '',
    serviceAdvisor: '',
    vin: '',
    registrationNumber: '',
    model: '',
    mileage: '',
    saleDealer: '',
    saleDate: '',
    ucSaleDealer: '',
    ucSaleDate: '',
    customerName: '',
    address: '',
    email: '',
    city: '',
    pin: '',
    mobileNumber: '',
    office: '',
    technician: '',
    specialMessage: '',
    visitType: '',
    demands: '',
    ccmId: '',
  });
  // Only the appointments inside the visible schedule range; dashboards use server-supplied today lists.
  const [appointments, setAppointments] = useState([]);
  const appointmentRequestRef = useRef({});
  const appointmentRangeRef = useRef({ requestedKey: null, loaded: null, inFlight: false });
  const loadAppointmentWindowRef = useRef(() => {});
  const [allocationCres, setAllocationCres] = useState([]);
  const [freeServiceCres, setFreeServiceCres] = useState([]);
  const [allocationsLoading, setAllocationsLoading] = useState(false);
  const [allocationFormOpen, setAllocationFormOpen] = useState(false);
  const [allocationSaving, setAllocationSaving] = useState(false);
  const [allocationError, setAllocationError] = useState('');
  const [allocationMessage, setAllocationMessage] = useState('');
  const [pendingRedistribution, setPendingRedistribution] = useState({
    pendingCustomers: 0,
    activeCreCount: 0,
  });
  const [allocationForm, setAllocationForm] = useState({ vehicleId: '', creId: '', serviceType: '', category: '' });
  const [customers, setCustomers] = useState([]);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [customersLoadingMore, setCustomersLoadingMore] = useState(false);
  const [customersPageInfo, setCustomersPageInfo] = useState({ total: 0, hasMore: false });
  const customersRequestRef = useRef(0);
  const [callLogs, setCallLogs] = useState([]);
  const [callLogsLoading, setCallLogsLoading] = useState(false);
  const [callForm, setCallForm] = useState({ customerId: '', vehicleId: '', outcome: 'CONTACTED', notes: '', nextAction: 'none', scheduledAt: '' });
  const [customerPanel, setCustomerPanel] = useState({ customerId: null, mode: 'options' });
  const [customersMenuOpen, setCustomersMenuOpen] = useState(false);
  const [freeServiceCustomerMenuOpen, setFreeServiceCustomerMenuOpen] = useState(false);
  const [freeServiceFollowUpMenuOpen, setFreeServiceFollowUpMenuOpen] = useState(false);
  const [dueRecords, setDueRecords] = useState([]);
  const [dueRecordsView, setDueRecordsView] = useState('');
  const [duePageInfo, setDuePageInfo] = useState({});
  const [dueLoadingMore, setDueLoadingMore] = useState({});
  const [followUpPageInfo, setFollowUpPageInfo] = useState({});
  const [followUpsLoadingMore, setFollowUpsLoadingMore] = useState({});
  const [dueLoading, setDueLoading] = useState(false);
  const [dueError, setDueError] = useState('');
  const [dueSearch, setDueSearch] = useState('');
  const [dueAppliedFilters, setDueAppliedFilters] = useState({});
  const [followUpSearch, setFollowUpSearch] = useState('');
  const [followUpAppliedFilters, setFollowUpAppliedFilters] = useState({});
  const [accordionDueCategoryFilter, setAccordionDueCategoryFilter] = useState('');
  const [accordionRepairTypeFilter, setAccordionRepairTypeFilter] = useState('');
  const [serviceListFilters, setServiceListFilters] = useState({});
  const [allocationSearch, setAllocationSearch] = useState('');
  const [dueIssues, setDueIssues] = useState([]);
  const [followUpMenuOpen, setFollowUpMenuOpen] = useState(false);
  const [performanceMenuOpen, setPerformanceMenuOpen] = useState(false);
  const [quotaNotices, setQuotaNotices] = useState(null);
  const [board, setBoard] = useState(null);
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardError, setBoardError] = useState('');
  const [boardDate, setBoardDate] = useState('');
  const [dashboardData, setDashboardData] = useState(null);
  const [appointmentConfirmDelete, setAppointmentConfirmDelete] = useState(null);
  const [appointmentDeletingId, setAppointmentDeletingId] = useState(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [masterListTeam, setMasterListTeam] = useState('');
  const masterListRequestRef = useRef(0);
  const masterListControllerRef = useRef({});
  const dueControllerRef = useRef({});
  const masterListLoadMoreRef = useRef(false);
  const dueRequestRef = useRef({});
  const dueLoadMoreRef = useRef({});
  const followUpRequestRef = useRef({});
  const followUpControllerRef = useRef({});
  const followUpLoadMoreRef = useRef({});
  const masterListAppliedFiltersRef = useRef('');
  const [, setInitialDataLoading] = useState(true);
  const [initialDataError, setInitialDataError] = useState('');
  const [wpYear, setWpYear] = useState(new Date().getFullYear());
  const [wpMonth, setWpMonth] = useState(new Date().getMonth() + 1);
  const [wpFranchiseId, setWpFranchiseId] = useState('');
  const [wpWorkshopId, setWpWorkshopId] = useState('');
  const [wpCcmId, setWpCcmId] = useState('');
  const [workshopExportFilters, setWorkshopExportFilters] = useState(null);
  const [wpCreId, setWpCreId] = useState('');
  const [wpData, setWpData] = useState(null);
  const [wpLoading, setWpLoading] = useState(false);
  const [wpError, setWpError] = useState('');
  const [selectedDay, setSelectedDay] = useState(() => localDateKey(new Date()));
  const defaultWeekDays = Array.from({ length: 7 }, (_, offset) => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return {
      key: localDateKey(date),
      weekday: date.toLocaleDateString(undefined, { weekday: 'short' }),
      label: date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
    };
  });
  const weekDays = defaultWeekDays.some((day) => day.key === selectedDay)
    ? defaultWeekDays
    : Array.from({ length: 7 }, (_, offset) => {
      const [year, month, day] = selectedDay.split('-').map(Number);
      const date = new Date(year, month - 1, day + offset);
      return {
        key: localDateKey(date),
        weekday: date.toLocaleDateString(undefined, { weekday: 'short' }),
        label: date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
      };
    });
  const [callSaving, setCallSaving] = useState(false);
  const [callError, setCallError] = useState('');
  const [callMessage, setCallMessage] = useState('');
  const [profileCallNotice, setProfileCallNotice] = useState(null);
  const [performance, setPerformance] = useState(null);
  const [performanceLoading, setPerformanceLoading] = useState(false);
  const [performanceError, setPerformanceError] = useState('');
  const [performanceCallsPage, setPerformanceCallsPage] = useState(1);
  const [performanceYear, setPerformanceYear] = useState(new Date().getFullYear());
  const [performanceMonth, setPerformanceMonth] = useState(new Date().getMonth() + 1);
  const [performanceDate, setPerformanceDate] = useState(() => localDateKey(new Date()));
  const [performanceRange, setPerformanceRange] = useState('day');
  const [performanceCreId, setPerformanceCreId] = useState('');
  const [followUps, setFollowUps] = useState([]);
  const [followUpsSource, setFollowUpsSource] = useState('');
  const [followUpsLoading, setFollowUpsLoading] = useState(false);
  const [followUpError, setFollowUpError] = useState('');
  const [appointmentsLoading, setAppointmentsLoading] = useState(false);
  const [appointmentFormOpen, setAppointmentFormOpen] = useState(false);
  const [appointmentSaving, setAppointmentSaving] = useState(false);
  const [appointmentError, setAppointmentError] = useState('');
  const [appointmentMessage, setAppointmentMessage] = useState('');
  const [appointmentForm, setAppointmentForm] = useState({ customerId: '', vehicleId: '', customerName: '', vehicleName: '', scheduledAt: '' });
  const appointmentWindow = appointmentWindowFor([...weekDays.map((day) => day.key), selectedDay]);
  const appointmentWindowKey = appointmentWindow.key;
  const appointmentWindowRef = useRef(appointmentWindow);
  appointmentWindowRef.current = appointmentWindow;
  const appointmentPicker = usePickerCustomers(
    appointmentFormOpen && activeView === 'Appointments' && currentRole !== 'FREE_SERVICE_CRE',
    appointmentForm.customerId ? (row) => row.id === appointmentForm.customerId : null,
  );
  const allocationPicker = usePickerCustomers(
    allocationFormOpen && activeView === 'Allocations' && ['ADMIN', 'GM'].includes(currentRole),
    allocationForm.vehicleId ? (row) => row.vehicles?.some((vehicle) => vehicle.id === allocationForm.vehicleId) : null,
  );
  // Refetch only when the visible range itself changes (for example after midnight); opening the view loads it explicitly.
  useEffect(() => {
    if (activeView !== 'Appointments' || !currentUser) return;
    if (appointmentRangeRef.current.requestedKey === appointmentWindowKey) return;
    loadAppointmentWindowRef.current(appointmentWindowRef.current);
  }, [activeView, currentUser, appointmentWindowKey, selectedDay]);
  const [imports, setImports] = useState([]);
  const [importsLoading, setImportsLoading] = useState(false);
  const [importsMoreLoading, setImportsMoreLoading] = useState(false);
  const [importsHasMore, setImportsHasMore] = useState(false);
  const [importsNextCursor, setImportsNextCursor] = useState(null);
  const importHistoryRequestRef = useRef(0);
  const [importUploading, setImportUploading] = useState(false);
  const [importError, setImportError] = useState('');
  const [importMessage, setImportMessage] = useState('');
  const [importResult, setImportResult] = useState(null);
  const [importFile, setImportFile] = useState(null);
  const [importRollbackBatch, setImportRollbackBatch] = useState(null);
  const [importRollbackError, setImportRollbackError] = useState('');
  const [importRollbackSaving, setImportRollbackSaving] = useState(false);
  const [importRecoverySaving, setImportRecoverySaving] = useState(false);
  const [permanentDeletion, setPermanentDeletion] = useState(null);
  const [permanentDeletionPreviewLoading, setPermanentDeletionPreviewLoading] = useState(false);
  const [permanentDeletionSaving, setPermanentDeletionSaving] = useState(false);
  const [permanentDeletionError, setPermanentDeletionError] = useState('');
  const [importCcmId, setImportCcmId] = useState('');
  const [importHistoryCcmId, setImportHistoryCcmId] = useState('');
  const [importHistoryCcms, setImportHistoryCcms] = useState([]);
  const [customerFormOpen, setCustomerFormOpen] = useState(false);
  const [customerSaving, setCustomerSaving] = useState(false);
  const [customerMessage, setCustomerMessage] = useState('');
  const [customerError, setCustomerError] = useState('');
  const [customerForm, setCustomerForm] = useState({
    fullName: '',
    mobileNumber: '',
    email: '',
    ccmId: '',
    vehicles: [{ vin: '', registrationNumber: '', model: '', year: '' }],
  });
  const [franchises, setFranchises] = useState([]);
  const [deletedOrgUsers, setDeletedOrgUsers] = useState([]);
  const [workshops, setWorkshops] = useState([]);
  const [unresolvedOrg, setUnresolvedOrg] = useState({
    gmsWithoutFranchise: [],
    ccmsWithoutWorkshop: [],
    cresWithoutValidCcm: [],
  });
  const [managedUsers, setManagedUsers] = useState([]);
  const [managedTeams, setManagedTeams] = useState({ gms: [], ccms: [], cres: [] });
  const [managedUsersLoading, setManagedUsersLoading] = useState(false);
  const [managedUsersError, setManagedUsersError] = useState('');
  const [managedUsersMessage, setManagedUsersMessage] = useState('');
  const [userFormOpen, setUserFormOpen] = useState(false);
  const [userFormClosing, setUserFormClosing] = useState(false);
  const [userFormContext, setUserFormContext] = useState(null);
  const [editingUserId, setEditingUserId] = useState(null);
  const [userSaving, setUserSaving] = useState(false);
  const [passwordUnlocked, setPasswordUnlocked] = useState(false);
  const [userForm, setUserForm] = useState({ name: '', username: '', password: '', phone: '', role: 'CRE', ccmId: '', gmId: '', dealerCode: '', freeServiceEnabled: false, warrantyEnabled: false });
  const [selectedCcm, setSelectedCcm] = useState(null);
  const [ccmProfile, setCcmProfile] = useState(null);
  const [monthlyYear, setMonthlyYear] = useState(new Date().getFullYear());
  const [monthlyMonth, setMonthlyMonth] = useState(new Date().getMonth() + 1);
  const [monthlyEntries, setMonthlyEntries] = useState([]);
  const [monthlyImports, setMonthlyImports] = useState([]);
  const [monthlyLoading, setMonthlyLoading] = useState(false);
  const [monthlyError, setMonthlyError] = useState('');
  const [monthlyMessage, setMonthlyMessage] = useState('');
  const [monthlyForm, setMonthlyForm] = useState({ customerName: '', mobileNumber: '', email: '', vin: '', registrationNumber: '', model: '', vehicleYear: '', serviceType: '', lastVisitDate: '', nextServiceDueDate: '', notes: '' });
  const [monthlyFile, setMonthlyFile] = useState(null);
  const [monthlyPreview, setMonthlyPreview] = useState(null);
  const [monthlyBusy, setMonthlyBusy] = useState(false);
  const customerProfileRequestRef = useRef({ id: 0, customerId: null, promise: null });
  const customerNavigationBusyRef = useRef(false);
  const customerNavigationRouteRef = useRef(location.key);
  const pendingNavigationRef = useRef(null);
  const routeActionsRef = useRef({});
  const userFormDialogRef = useRef(null);
  const userFormCloseButtonRef = useRef(null);
  const userFormCloseTimerRef = useRef(null);
  const previousUserFormFocusRef = useRef(null);
  const customerCallModalRef = useRef(null);
  const userSavingRef = useRef(false);
  const importRequestKeyRef = useRef(null);
  const initialLoadPromiseRef = useRef(null);
  const lastLoadedRouteKeyRef = useRef('');

  function setActiveView(view, options = {}) {
    const ccmId = options.ccmId || selectedCcm?.ccmId || currentUser?.ccmId || '';
    const targetPath = pathForView(view, ccmId);
    if (location.pathname !== targetPath) navigate(targetPath, { replace: options.replace === true });
  }

  function closeUserForm({ force = false } = {}) {
    if (userSavingRef.current && !force) return;
    if (userFormCloseTimerRef.current) window.clearTimeout(userFormCloseTimerRef.current);
    setUserFormClosing(true);
    userFormCloseTimerRef.current = window.setTimeout(() => {
      setUserFormOpen(false);
      setUserFormClosing(false);
      setUserFormContext(null);
      setEditingUserId(null);
      userFormCloseTimerRef.current = null;
    }, 140);
  }

  useEffect(() => {
    let isMounted = true;

    if (!initialLoadPromiseRef.current) {
      initialLoadPromiseRef.current = api.get('/auth/me').then((response) => response.data.user);
    }
    initialLoadPromiseRef.current.then((user) => {
      if (!isMounted) return;
      setCurrentUser(user);
      setAuthChecked(true);
      setInitialDataLoading(true);
      const role = String(user?.role || '').toUpperCase();
      const requests = [api.get('/dashboard/summary')];
      if (['CCM', 'CRE'].includes(role)) requests.push(api.get('/call-list?limit=50&offset=0'));
      if (role === 'CCM') requests.push(api.get('/teams'));
      Promise.all(requests).then(([summaryResponse, masterResponse, teamResponse]) => {
        if (!isMounted) return;
        setDashboardData(summaryResponse.data);
        if (masterResponse) {
          if (masterResponse.headers['x-workshop-timezone']) setWorkshopTimeZone(masterResponse.headers['x-workshop-timezone']);
          setCalls(masterResponse.data.records || []);
          setMasterListPageInfo({
            total: masterResponse.data.total || 0,
            hasMore: masterResponse.data.hasMore === true,
            offset: masterResponse.data.offset || 0,
            statusCounts: masterResponse.data.statusCounts || null,
          });
        }
        if (teamResponse) {
          setAllocationCres(teamResponse.data.cres || []);
          setMasterListCcms(teamResponse.data.ccms || []);
        }
        setSummary([
          { label: 'Total customers', value: summaryResponse.data.totalCustomers, change: 'Current total' },
          { label: 'Active vehicles', value: summaryResponse.data.activeVehicles, change: 'Current total' },
          { label: 'Calls today', value: summaryResponse.data.todaysCalls, change: `${summaryResponse.data.pendingFollowUps} follow-ups pending` },
          { label: 'Appointments', value: summaryResponse.data.appointmentCount, change: 'Today' },
        ]);
        if (role === 'CCM') {
          api.get('/notifications/quota').then((response) => {
            if (isMounted) setQuotaNotices(response.data);
          }).catch((error) => console.warn('Could not load CCM quota notices.', error));
        } else {
          setQuotaNotices(null);
        }
      }).catch((error) => {
        if (!isMounted) return;
        if (error.response?.status === 401) {
          setCurrentUser(null);
          return;
        }
        console.error('Dashboard load failed.', error);
        setInitialDataError(error.response?.data?.message || 'We could not load the data required to open your workspace.');
      }).finally(() => {
        if (!isMounted) return;
        setInitialDataLoading(false);
        setLoading(false);
      });
    }).catch((error) => {
      if (!isMounted) return;
      if (error.response?.status !== 401) {
        console.error('Authentication check failed.', error);
        setInitialDataError(error.response?.data?.message || 'We could not load the data required to open your workspace.');
      } else {
        setCurrentUser(null);
        setAuthChecked(true);
      }
      setInitialDataLoading(false);
      setLoading(false);
    });

    return () => {
      isMounted = false;
    };
  }, [sessionVersion]);

  async function submitLogin(event) {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError('');
    try {
      await api.post('/auth/login', loginForm);
      initialLoadPromiseRef.current = null;
      setInitialDataLoading(true);
      setInitialDataError('');
      setAuthChecked(false);
      setSessionVersion((version) => version + 1);
      setLoginForm((current) => ({ ...current, password: '' }));
    } catch (error) {
      setLoginError(error.response?.data?.message || 'Unable to sign in. Check your credentials and try again.');
    } finally {
      setLoginBusy(false);
    }
  }

  async function signOut() {
    try {
      await api.post('/auth/logout');
      setLoginError('');
    } catch (error) {
      console.warn('Server sign-out request failed; clearing the local session.', error.name);
      setLoginError(error.response?.status === 401
        ? ''
        : 'Could not confirm server sign-out. Your session may still be active; sign in and retry.');
    } finally {
      setCurrentUser(null);
      setAuthChecked(true);
      setInitialDataError('');
      setInitialDataLoading(false);
      setLoading(false);
      navigate('/login', { replace: true });
      setCustomersMenuOpen(false);
      setFollowUpMenuOpen(false);
      setPerformanceMenuOpen(false);
      setQuotaNotices(null);
      setPerformance(null);
      setPerformanceCreId('');
      setCalls([]);
      appointmentRequestRef.current.window?.abort();
      appointmentRangeRef.current = { requestedKey: null, loaded: null, inFlight: false };
      setAppointments([]);
    }
  }

  async function openCustomers() {
    setActiveView('Customers');
    setCustomerPanel({ customerId: null, mode: 'options' });
    setCustomersLoading(true);
    setCustomerError('');
    const requestId = customersRequestRef.current + 1;
    customersRequestRef.current = requestId;
    try {
      const response = await api.get(`/customers?limit=${CUSTOMER_PAGE_SIZE}&offset=0`);
      if (customersRequestRef.current !== requestId) return;
      setCustomers(response.data.customers || []);
      setCustomersPageInfo({ total: response.data.total || 0, hasMore: response.data.hasMore === true });
    } catch (error) {
      if (customersRequestRef.current !== requestId) return;
      setCustomerError(error.response?.data?.message || 'Could not load customers. Sign in and try again.');
    } finally {
      if (customersRequestRef.current === requestId) setCustomersLoading(false);
    }
  }

  async function loadMoreCustomers() {
    if (customersLoadingMore || customersLoading || !customersPageInfo.hasMore) return;
    const requestId = customersRequestRef.current;
    setCustomersLoadingMore(true);
    setCustomerError('');
    try {
      const response = await api.get(`/customers?limit=${CUSTOMER_PAGE_SIZE}&offset=${customers.length}`);
      if (customersRequestRef.current !== requestId) return;
      setCustomers((current) => {
        const seen = new Set(current.map((customer) => customer.id));
        return [...current, ...(response.data.customers || []).filter((customer) => !seen.has(customer.id))];
      });
      setCustomersPageInfo({ total: response.data.total || 0, hasMore: response.data.hasMore === true });
    } catch (error) {
      if (customersRequestRef.current === requestId) setCustomerError(error.response?.data?.message || 'Could not load more customers.');
    } finally {
      setCustomersLoadingMore(false);
    }
  }

  async function loadReports(year, month, ccmId, creId, franchiseId = '', workshopId = '') {
    setWpLoading(true);
    setWpError('');
    try {
      const params = new URLSearchParams({ year: String(year), month: String(month), tzOffset: String(new Date().getTimezoneOffset()) });
      if (franchiseId) params.set('franchiseId', franchiseId);
      if (workshopId) params.set('workshopId', workshopId);
      if (ccmId) params.set('ccmId', ccmId);
      if (creId) params.set('creId', creId);
      const response = await api.get(`/performance/workshop?${params}`);
      setWpData(response.data);
    } catch (error) {
      setWpError(error.response?.data?.message || 'Could not load workshop performance.');
    } finally {
      setWpLoading(false);
    }
  }

  async function openReports() {
    setActiveView('Reports');
    setWpLoading(true);
    setWpError('');
    try {
      const teamsResponse = await api.get('/teams');
      const franchises = teamsResponse.data.franchises || [];
      const workshops = teamsResponse.data.workshops || [];
      const ccms = teamsResponse.data.ccms || [];
      const cres = teamsResponse.data.cres || [];
      const selectedFranchiseId = franchises.some((f) => f.id === wpFranchiseId) ? wpFranchiseId : '';
      const selectedWorkshopId = workshops.some((w) => w.id === wpWorkshopId && (!selectedFranchiseId || w.franchiseId === selectedFranchiseId))
        ? wpWorkshopId
        : '';
      const selectedCcmId = ccms.some((ccm) => ccm.ccmId === wpCcmId && (!selectedWorkshopId || ccm.workshopId === selectedWorkshopId)) ? wpCcmId : '';
      const selectedCreId = cres.some((cre) => (
        cre.id === wpCreId
        && (!selectedCcmId || cre.ccmId === selectedCcmId)
        && (!selectedWorkshopId || cre.workshopId === selectedWorkshopId)
      ))
        ? wpCreId
        : '';
      setMasterListFranchises(franchises);
      setMasterListWorkshops(workshops);
      setMasterListCres(cres);
      setMasterListCcms(ccms);
      setWpFranchiseId(selectedFranchiseId);
      setWpWorkshopId(selectedWorkshopId);
      setWpCcmId(selectedCcmId);
      setWpCreId(selectedCreId);
      await loadReports(wpYear, wpMonth, selectedCcmId, selectedCreId, selectedFranchiseId, selectedWorkshopId);
    } catch (error) {
      setWpError(error.response?.data?.message || 'Could not load teams.');
      setWpData(null);
      setWpLoading(false);
    }
  }

  function changeWorkshopFilter(next) {
    const franchiseChanged = Object.hasOwn(next, 'franchiseId') && next.franchiseId !== wpFranchiseId;
    const workshopChanged = Object.hasOwn(next, 'workshopId') && next.workshopId !== wpWorkshopId;
    const ccmChanged = Object.hasOwn(next, 'ccmId') && next.ccmId !== wpCcmId;
    const filter = {
      year: wpYear,
      month: wpMonth,
      franchiseId: wpFranchiseId,
      workshopId: wpWorkshopId,
      ccmId: wpCcmId,
      creId: wpCreId,
      ...next,
    };
    if (franchiseChanged) {
      filter.workshopId = '';
      filter.ccmId = '';
      filter.creId = '';
    } else if (workshopChanged) {
      filter.ccmId = '';
      filter.creId = '';
    } else if (ccmChanged) {
      filter.creId = '';
    } else if (!Object.hasOwn(next, 'creId')) {
      filter.creId = wpCreId;
    }
    setWpYear(filter.year);
    setWpMonth(filter.month);
    setWpFranchiseId(filter.franchiseId);
    setWpWorkshopId(filter.workshopId);
    setWpCcmId(filter.ccmId);
    setWpCreId(filter.creId);
    loadReports(filter.year, filter.month, filter.ccmId, filter.creId, filter.franchiseId, filter.workshopId);
  }

  const refreshMasterList = useCallback(async (filters, { offset = 0, append = false, throwOnError = false, fresh = false } = {}) => {
    const requestId = masterListRequestRef.current + 1;
    masterListRequestRef.current = requestId;
    masterListAppliedFiltersRef.current = JSON.stringify(filters);
    const controller = beginRequest(masterListControllerRef.current, 'master');
    if (append) setMasterListLoadingMore(true);
    else setMasterListLoading(true);
    setMasterListError('');
    try {
      const response = await api.get(`/call-list${masterListQuery({ ...filters, offset })}${fresh ? '&fresh=1' : ''}`, { signal: controller.signal });
      if (throwOnError && requestId !== masterListRequestRef.current) throw new Error('List refresh was superseded.');
      if (requestId === masterListRequestRef.current) {
        if (response.headers['x-workshop-timezone']) setWorkshopTimeZone(response.headers['x-workshop-timezone']);
        const nextRecords = response.data.records || [];
        const pageInfo = {
          total: response.data.total || 0,
          hasMore: response.data.hasMore === true,
          offset: response.data.offset || 0,
          statusCounts: response.data.statusCounts || null,
        };
        setCalls((current) => append
          ? [...current, ...nextRecords.filter((record) => !current.some((existing) => existing.id === record.id))]
          : nextRecords);
        setMasterListPageInfo(pageInfo);
      }
    } catch (error) {
      if (isCanceled(error)) {
        if (throwOnError) throw error;
        return;
      }
      if (requestId === masterListRequestRef.current) {
        setMasterListError(error.response?.data?.message || 'Could not load the master call list.');
      }
      if (throwOnError) throw error;
    } finally {
      if (requestId === masterListRequestRef.current) {
        setMasterListLoading(false);
        setMasterListLoadingMore(false);
      }
    }
  }, []);

  async function loadMoreMasterList() {
    if (masterListLoadMoreRef.current || !masterListPageInfo.hasMore) return;
    masterListLoadMoreRef.current = true;
    try {
      await refreshMasterList({
        search: masterListSearch,
        creId: masterListCreFilter,
        dueCategory: masterListDueFilter,
        repairType: masterListRepairFilter,
        contactStatus: masterListContactFilter,
        ...masterDateFilters,
        ccmId: ['ADMIN', 'GM'].includes(currentRole) ? masterListTeam : '',
      }, { offset: masterListPageInfo.offset + 50, append: true });
    } finally {
      masterListLoadMoreRef.current = false;
    }
  }

  async function openMasterList() {
    setActiveView('Master list');
    const filters = {
      search: masterListSearch,
      creId: masterListCreFilter,
      dueCategory: masterListDueFilter,
      repairType: masterListRepairFilter,
      contactStatus: masterListContactFilter,
      ...masterDateFilters,
      ccmId: ['ADMIN', 'GM'].includes(currentRole) ? masterListTeam : '',
    };
    try {
      const requests = [refreshMasterList(filters)];
      if (String(currentUser?.role || '').toUpperCase() === 'CCM') {
        requests.push(api.get('/teams'));
      } else if (['ADMIN', 'GM'].includes(String(currentUser?.role || '').toUpperCase())) {
        requests.push(api.get('/teams'));
      }
      const [, teamsResponse] = await Promise.all(requests);
      setMasterListCres(teamsResponse?.data?.cres || []);
      setMasterListCcms(teamsResponse?.data?.ccms || []);
    } catch (error) {
      setMasterListError(error.response?.data?.message || 'Could not load the master call list.');
    }
  }

  function changeMasterListTeam(ccmId) {
    setMasterListTeam(ccmId);
    // A CRE from the previous team would no longer match, so the CRE filter resets with the team.
    setMasterListCreFilter('');
    refreshMasterList({
      search: masterListSearch,
      creId: '',
      dueCategory: masterListDueFilter,
      repairType: masterListRepairFilter,
      contactStatus: masterListContactFilter,
      ...masterDateFilters,
      ccmId,
    });
  }

  function changeMasterDateFilter(key, value) {
    masterListRequestRef.current += 1;
    masterListAppliedFiltersRef.current = '';
    masterListControllerRef.current.master?.abort();
    setCalls([]);
    setMasterListPageInfo({ total: 0, hasMore: false, offset: 0 });
    setMasterListLoading(false);
    setMasterListLoadingMore(false);
    setMasterDateFilters((current) => key ? { ...current, [key]: value } : {});
  }

  async function changeMasterListAssignee(recordId, assigneeId, record) {
    setMasterListSavingId(recordId);
    setMasterListError('');
    try {
      const response = record?.allocationOnly
        ? await api.patch(`/allocations/${record.allocationId}`, { creId: assigneeId })
        : await api.patch(`/allocations/master-call-list/${recordId}/assignee`, { assigneeId });
      const assignment = record?.allocationOnly
        ? {
          assigneeId: response.data.allocation.creId,
          assigneeName: response.data.allocation.cre?.name || null,
        }
        : response.data.record;
      setCalls((current) => current.map((record) => record.id === recordId
        ? { ...record, ...assignment }
        : record));
      // Due, Free Service and Warranty rows carry their master-list record id as `recordId` (or `id`).
      setDueRecords((current) => current.map((record) => (record.recordId || record.id) === recordId
        ? { ...record, assigneeId: assignment.assigneeId, assigneeName: assignment.assigneeName }
        : record));
    } catch (error) {
      setMasterListError(error.response?.data?.message || 'Could not update the CRE assignment.');
    } finally {
      setMasterListSavingId(null);
    }
  }

  async function submitMasterEntry(event) {
    event.preventDefault();
    setMasterEntrySaving(true);
    setMasterListError('');
    setMasterListMessage('');
    try {
      const payload = {
        ...masterEntryForm,
        year: masterEntryForm.year || undefined,
        ccmId: currentRole === 'CCM' ? currentUser.ccmId : masterEntryForm.ccmId,
        visitDate: masterEntryForm.visitDate || undefined,
        totalLaborCost: masterEntryForm.totalLaborCost || undefined,
        totalPartsCost: masterEntryForm.totalPartsCost || undefined,
      };
      await api.post('/call-list', payload);
      await refreshMasterList({
        search: masterListSearch,
        creId: masterListCreFilter,
        dueCategory: masterListDueFilter,
        repairType: masterListRepairFilter,
        contactStatus: masterListContactFilter,
        ...masterDateFilters,
      });
      setMasterEntryForm({
        serialNo: '',
        roNumber: '',
        visitDate: '',
        closingDate: '',
        gpDate: '',
        workType: '',
        serviceStatus: '',
        serviceAdvisor: '',
        vin: '',
        registrationNumber: '',
        model: '',
        mileage: '',
        saleDealer: '',
        saleDate: '',
        ucSaleDealer: '',
        ucSaleDate: '',
        customerName: '',
        address: '',
        email: '',
        city: '',
        pin: '',
        mobileNumber: '',
        office: '',
        technician: '',
        specialMessage: '',
        visitType: '',
        demands: '',
        ccmId: currentRole === 'CCM' ? currentUser.ccmId : '',
      });
      setMasterEntryFormOpen(false);
      setMasterListMessage('Customer added to the master call list.');
    } catch (error) {
      setMasterListError(error.response?.data?.message || 'Could not add the customer to the master call list.');
    } finally {
      setMasterEntrySaving(false);
    }
  }

  async function openUserManagement() {
    setActiveView('User Management');
    setManagedUsersLoading(true);
    setManagedUsersError('');
    try {
      const response = await api.get('/organization/hierarchy');
      const users = response.data.users || [];
      setFranchises(response.data.franchises || []);
      setWorkshops(response.data.workshops || []);
      setDeletedOrgUsers(response.data.deletedUsers || []);
      setUnresolvedOrg(response.data.unresolved || {
        gmsWithoutFranchise: [],
        ccmsWithoutWorkshop: [],
        cresWithoutValidCcm: [],
      });
      setManagedUsers(users);
      setManagedTeams({
        gms: users.filter((u) => u.role === 'GM' && u.status === 'active'),
        ccms: users.filter((u) => u.role === 'CCM' && u.status === 'active'),
        cres: users.filter((u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role) && u.status === 'active'),
      });
    } catch (error) {
      setManagedUsersError(error.response?.data?.message || 'Could not load user accounts.');
    } finally {
      setManagedUsersLoading(false);
    }
  }

  async function startUserEdit(user = null, preset = null) {
    let account = user;
    if (user?.id) {
      setManagedUsersLoading(true);
      setManagedUsersError('');
      try {
        const response = await api.get(`/users/${user.id}`);
        account = response.data.user;
        setManagedUsers((current) => current.map((entry) => entry.id === account.id ? account : entry));
      } catch (error) {
        setManagedUsersError(error.response?.data?.message || 'Could not load the latest account settings.');
        return;
      } finally {
        setManagedUsersLoading(false);
      }
    }

    if (userFormCloseTimerRef.current) {
      window.clearTimeout(userFormCloseTimerRef.current);
      userFormCloseTimerRef.current = null;
    }
    setEditingUserId(account?.id || null);
    setUserFormClosing(false);
    setPasswordUnlocked(false);
    setUserFormContext(account ? null : (preset || null));
    setUserForm({
      name: account?.name || '',
      username: account?.username || '',
      password: '',
      role: account?.role || preset?.role || 'CRE',
      ccmId: account?.ccmId || preset?.ccmId || '',
      gmId: account?.gmId || preset?.gmId || '',
      franchiseId: account?.franchiseId || preset?.franchiseId || '',
      workshopId: account?.workshopId || preset?.workshopId || '',
      phone: account?.phone || '',
      dealerCode: account?.dealerCode || '',
      freeServiceEnabled: account?.freeServiceEnabled === true,
      warrantyEnabled: account?.warrantyEnabled === true,
    });
    setUserFormOpen(true);
    setManagedUsersError('');
    setManagedUsersMessage('');
  }

  async function refreshDashboardSummary() {
    try {
      const summaryRes = await api.get('/dashboard/summary');
      setDashboardData(summaryRes.data);
      const nextSummary = [
        { label: 'Total customers', value: summaryRes.data.totalCustomers, change: 'Current total' },
        { label: 'Active vehicles', value: summaryRes.data.activeVehicles, change: 'Current total' },
        { label: 'Calls today', value: summaryRes.data.todaysCalls, change: `${summaryRes.data.pendingFollowUps} follow-ups pending` },
        { label: 'Appointments', value: summaryRes.data.appointmentCount, change: 'Today' },
      ];
      setSummary(nextSummary);
    } catch (e) {
      console.error('Failed to refresh dashboard summary', e);
    }
  }

  async function submitManagedUser(event) {
    event.preventDefault();
    setUserSaving(true);
    setManagedUsersError('');
    setManagedUsersMessage('');
    const payload = {
      ...userForm,
      ccmId: userForm.ccmId || undefined,
      gmId: userForm.gmId || undefined,
      franchiseId: userForm.role === 'GM' ? (userForm.franchiseId || null) : undefined,
      workshopId: userForm.role === 'CCM' ? (userForm.workshopId || null) : undefined,
      phone: userForm.phone || null,
      dealerCode: userForm.dealerCode || null,
      password: userForm.password || undefined,
    };
    if (!editingUserId && !payload.password) {
      setManagedUsersError('A password of at least 8 characters is required for new accounts.');
      setUserSaving(false);
      return;
    }
    try {
      const response = editingUserId
        ? await api.patch(`/users/${editingUserId}`, payload)
        : await api.post('/users', payload);
      const previousUser = managedUsers.find(({ id }) => id === editingUserId);
      setManagedUsers((current) => editingUserId
        ? current.map((user) => user.id === editingUserId ? response.data.user : user)
        : [response.data.user, ...current]);
      closeUserForm({ force: true });
      const transferredCre = previousUser
        && ['CRE', 'FREE_SERVICE_CRE'].includes(previousUser.role)
        && previousUser.ccmId !== response.data.user.ccmId;
      setManagedUsersMessage(transferredCre
        ? `CRE transferred to ${response.data.user.ccmId}. ${response.data.pendingCustomers || 0} customer${response.data.pendingCustomers === 1 ? '' : 's'} remain in ${previousUser.ccmId}'s pending allocation pool; no customer or operational data was transferred.`
        : editingUserId ? 'Account updated.' : 'Account created.');
      await refreshDashboardSummary();
      await openUserManagement();
    } catch (error) {
      setManagedUsersError(error.response?.data?.message || 'Could not save user account.');
    } finally {
      setUserSaving(false);
    }
  }

  async function toggleManagedUserStatus(user) {
    setManagedUsersError('');
    setManagedUsersMessage('');
    const status = user.status === 'active' ? 'inactive' : 'active';
    try {
      const response = await api.patch(`/users/${user.id}/status`, { status });
      setManagedUsers((current) => current.map((entry) => entry.id === user.id ? response.data.user : entry));
      setManagedUsersMessage(status === 'inactive'
        ? ['CRE', 'FREE_SERVICE_CRE'].includes(user.role)
          ? `CRE deactivated. ${response.data.pendingCustomers || 0} customer${response.data.pendingCustomers === 1 ? '' : 's'} are now in the CCM's pending allocation pool.`
          : 'Account deactivated.'
        : 'Account activated. Existing CRE-removal customers remain pending until the CCM explicitly allocates them.');
      await refreshDashboardSummary();
      await openUserManagement();
    } catch (error) {
      setManagedUsersError(error.response?.data?.message || 'Could not update account status.');
    }
  }

  async function deleteManagedAccount(user) {
    const confirmation = ['CRE', 'FREE_SERVICE_CRE'].includes(user.role)
      ? `Permanently delete ${user.username} (${user.role === 'CRE' ? 'CRE' : 'Free-Service CRE'})? Their assigned customers will remain in this CCM's pending allocation pool for the CCM to allocate manually. Customer, vehicle, repair and call history will be retained.`
      : `Delete ${user.username} (${user.role})? This cannot be undone.`;
    if (!window.confirm(confirmation)) return;
    setManagedUsersError('');
    setManagedUsersMessage('');
    try {
      const response = await api.delete(`/users/${user.id}`);
      if (response.data.softDeleted) {
        setManagedUsers((current) => current.map((entry) => entry.id === user.id ? { ...entry, status: 'inactive' } : entry));
        setManagedUsersMessage('Account deactivated and any customer assignments redistributed. Historical records are retained.');
      } else {
        setManagedUsers((current) => current.filter((entry) => entry.id !== user.id));
        if (['CRE', 'FREE_SERVICE_CRE'].includes(user.role)) {
          const outcome = response.data.redistribution;
          const assignmentResult = outcome?.pendingCustomers
              ? `${outcome.pendingCustomers} customer${outcome.pendingCustomers === 1 ? '' : 's'} moved to the CCM's pending allocation pool.`
              : 'No assigned customer records required reassignment.';
          setManagedUsersMessage(`Account permanently deleted. ${assignmentResult} Repair, call, appointment, assignment, and report history is retained.`);
        } else {
          setManagedUsersMessage('Account deleted. Historical customer and monthly records are retained.');
        }
      }
      await refreshDashboardSummary();
      await openUserManagement();
    } catch (error) {
      setManagedUsersError(error.response?.data?.message || 'Could not delete account.');
    }
  }

  async function openOwnMonthlyData() {
    if (!currentUser?.ccmId) return;
    const ccm = managedTeams.ccms.find((item) => item.ccmId === currentUser.ccmId);
    const selected = {
      ccmId: currentUser.ccmId,
      name: ccm?.name || `CCM ${currentUser.ccmId}`,
    };
    setSelectedCcm(selected);
    setCcmProfile(null);
    setActiveView('CcmProfile', { ccmId: selected.ccmId });
    const year = new Date().getFullYear();
    const month = new Date().getMonth() + 1;
    setMonthlyYear(year);
    setMonthlyMonth(month);
    setMonthlyError('');
    setMonthlyMessage('');
    await loadMonthlyData(selected.ccmId, year, month);
  }

  async function openCcmProfile(user) {
    setSelectedCcm(user);
    setActiveView('CcmProfile', { ccmId: user.ccmId });
    const year = new Date().getFullYear();
    const month = new Date().getMonth() + 1;
    setMonthlyYear(year);
    setMonthlyMonth(month);
    setMonthlyError('');
    setMonthlyMessage('');
    setMonthlyLoading(true);
    try {
      const response = await api.get(`/ccms/${user.ccmId}/profile`);
      setCcmProfile(response.data);
    } catch (error) {
      setMonthlyError(error.response?.data?.message || 'Could not load the CCM profile.');
    } finally {
      setMonthlyLoading(false);
    }
    await loadMonthlyData(user.ccmId, year, month);
  }

  async function loadMonthlyData(ccmId = selectedCcm?.ccmId, year = monthlyYear, month = monthlyMonth) {
    if (!ccmId) return;
    setMonthlyLoading(true);
    setMonthlyError('');
    try {
      const query = `?year=${year}&month=${month}`;
      const [dataResponse, historyResponse] = await Promise.all([
        api.get(`/ccms/${ccmId}/monthly-customer-data${query}`),
        api.get(`/ccms/${ccmId}/monthly-customer-data/history${query}`),
      ]);
      setMonthlyEntries(dataResponse.data.entries || []);
      setMonthlyImports(historyResponse.data.imports || []);
    } catch (error) {
      setMonthlyError(error.response?.data?.message || 'Could not load monthly customer data.');
    } finally {
      setMonthlyLoading(false);
    }
  }

  async function changeMonthlyPeriod(year, month) {
    setMonthlyYear(year);
    setMonthlyMonth(month);
    setMonthlyPreview(null);
    setMonthlyMessage('');
    await loadMonthlyData(selectedCcm?.ccmId, year, month);
  }

  async function submitMonthlyEntry(event) {
    event.preventDefault();
    if (!selectedCcm) return;
    setMonthlyBusy(true);
    setMonthlyError('');
    setMonthlyMessage('');
    const payload = {
      ...monthlyForm,
      vehicleYear: monthlyForm.vehicleYear || undefined,
      lastVisitDate: monthlyForm.lastVisitDate || undefined,
      nextServiceDueDate: monthlyForm.nextServiceDueDate || undefined,
    };
    try {
      const response = await api.post(`/ccms/${selectedCcm.ccmId}/monthly-customer-data?year=${monthlyYear}&month=${monthlyMonth}`, payload);
      setMonthlyEntries((current) => [response.data.entry, ...current]);
      setMonthlyForm({ customerName: '', mobileNumber: '', email: '', vin: '', registrationNumber: '', model: '', vehicleYear: '', serviceType: '', lastVisitDate: '', nextServiceDueDate: '', notes: '' });
      setMonthlyMessage('Customer added to the selected month.');
    } catch (error) {
      setMonthlyError(error.response?.data?.message || 'Could not add monthly customer data.');
    } finally {
      setMonthlyBusy(false);
    }
  }

  async function previewMonthlyImport(event) {
    event.preventDefault();
    if (!monthlyFile || !selectedCcm) return;
    setMonthlyBusy(true);
    setMonthlyError('');
    setMonthlyMessage('');
    try {
      let content;
      if (monthlyFile.name.toLowerCase().endsWith('.csv')) {
        content = await monthlyFile.text();
      } else {
        const bytes = new Uint8Array(await monthlyFile.arrayBuffer());
        let binary = '';
        for (let index = 0; index < bytes.length; index += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        }
        content = btoa(binary);
      }
      const response = await api.post(`/ccms/${selectedCcm.ccmId}/monthly-customer-data/preview?year=${monthlyYear}&month=${monthlyMonth}`, { fileName: monthlyFile.name, content });
      setMonthlyPreview(response.data);
    } catch (error) {
      setMonthlyError(error.response?.data?.message || 'Could not preview the selected file.');
    } finally {
      setMonthlyBusy(false);
    }
  }

  async function commitMonthlyImport() {
    if (!monthlyFile || !monthlyPreview || !selectedCcm) return;
    setMonthlyBusy(true);
    setMonthlyError('');
    try {
      let content;
      if (monthlyFile.name.toLowerCase().endsWith('.csv')) content = await monthlyFile.text();
      else {
        const bytes = new Uint8Array(await monthlyFile.arrayBuffer());
        let binary = '';
        for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        content = btoa(binary);
      }
      const response = await api.post(`/ccms/${selectedCcm.ccmId}/monthly-customer-data/import?year=${monthlyYear}&month=${monthlyMonth}`, { fileName: monthlyFile.name, content });
      setMonthlyMessage(`Import complete: ${response.data.import.addedRows} added, ${response.data.import.skippedRows} skipped, ${response.data.import.rejectedRows} rejected.`);
      setMonthlyPreview(null);
      setMonthlyFile(null);
      await loadMonthlyData(selectedCcm.ccmId);
      const profileResponse = await api.get(`/ccms/${selectedCcm.ccmId}/profile`);
      setCcmProfile(profileResponse.data);
      const callListResponse = await api.get('/call-list?limit=50&offset=0');
      setCalls(callListResponse.data.records || []);
      setMasterListPageInfo({
        total: callListResponse.data.total || 0,
        hasMore: callListResponse.data.hasMore === true,
        offset: callListResponse.data.offset || 0,
      });
    } catch (error) {
      setMonthlyError(error.response?.data?.message || 'Could not import monthly customer data.');
    } finally {
      setMonthlyBusy(false);
    }
  }

  function startCall(customer, vehicleId, { callSource = 'SERVICE', milestoneId = '', callOrigin = '', originRecordId = '', expectedCohortKey = '', originalVehicleLabel = '' } = {}) {
    setCallError('');
    setCallMessage('');
    setProfileCallNotice(null);
    setCallForm({ customerId: customer.id, vehicleId: vehicleId || customer.vehicles?.[0]?.id || '', originalVehicleId: vehicleId || '', originalVehicleLabel, outcome: 'CONTACTED', notes: '', nextAction: 'none', scheduledAt: '', callSource, milestoneId, callOrigin, originRecordId, expectedCohortKey });
    setCustomerPanel({ customerId: customer.id, mode: 'call' });
  }

  async function startCallFromMasterRecord(record) {
    setCallError('');
    setCallMessage('');
    if (!record.customerId || record.assigneeId !== currentUser?.id) {
      setCallError('You can only call customers assigned to you.');
      return;
    }

    let customer = customers.find((entry) => entry.id === record.customerId);
    if (!customer) {
      try {
        const response = await api.get(`/customers/${encodeURIComponent(record.customerId)}`);
        customer = response.data.customer;
        if (customer) setCustomers((current) => [customer, ...current.filter((entry) => entry.id !== customer.id)]);
      } catch (error) {
        setCallError(error.response?.status === 404 ? 'This assigned customer is not available. Reload the Master Call List and try again.' : error.response?.data?.message || 'Could not load this assigned customer.');
        return;
      }
    }
    if (!customer) {
      setCallError('This assigned customer is not available. Reload the Master Call List and try again.');
      return;
    }
    startCall(customer, record.vehicleId, { callSource: 'SERVICE', callOrigin: 'MASTER', originRecordId: record.id, originalVehicleLabel: [record.model, record.registrationNumber, record.vin].filter(Boolean).join(' / ') });
  }

  const loadDueData = useCallback(async (viewName, {
    offset = 0,
    cursor = '',
    append = false,
    search = dueSearch,
    dueCategory = accordionDueCategoryFilter,
    repairType = accordionRepairTypeFilter,
    throwOnError = false,
    fresh = false,
  } = {}) => {
    const view = dueViews[viewName];
    if (append && dueLoadMoreRef.current[viewName]) return;
    if (append) dueLoadMoreRef.current[viewName] = true;
    const requestId = (dueRequestRef.current[viewName] || 0) + 1;
    dueRequestRef.current[viewName] = requestId;
    if (append) setDueLoadingMore((current) => ({ ...current, [viewName]: true }));
    else {
      dueControllerRef.current[`${viewName}:more`]?.abort();
      setDueLoading(true);
    }
    const controller = beginRequest(dueControllerRef.current, `${viewName}:${append ? 'more' : 'page'}`);
    setDueError('');
    try {
      const params = new URLSearchParams({ limit: '50', offset: String(offset) });
      if (fresh) params.set('fresh', '1');
      if (search.trim()) params.set('search', search.trim());
      if (dueCategory) params.set('dueCategory', dueCategory);
      if (repairType) params.set('repairType', repairType);
      for (const [key, value] of Object.entries(serviceListFilters)) {
        if (value && key !== 'pastDueOnly') params.set(key, value);
      }
      if (view.kind === 'due' && serviceListFilters.pastDueOnly === 'true') params.set('pastDue', 'true');
      if (view.kind === 'due') params.set('window', view.window);
      if (view.kind === 'due' && cursor) params.set('cursor', cursor);
      const endpoint = `${view.kind === 'free' ? '/free-service' : view.kind === 'warranty' ? '/warranty' : '/call-list/due'}?${params}`;
      const dueResponse = await api.get(endpoint, { signal: controller.signal });
      if (requestId !== dueRequestRef.current[viewName]) {
        if (throwOnError) throw new Error('List refresh was superseded.');
        return;
      }
      const nextRecords = dueResponse.data.records || [];
      setDueRecordsView(viewName);
      setDueRecords((current) => append
        ? [...current, ...nextRecords.filter((record) => !current.some((existing) => existing.id === record.id))]
        : nextRecords);
      setDuePageInfo((current) => ({
        ...current,
        [viewName]: {
          total: dueResponse.data.total || 0,
          hasMore: dueResponse.data.hasMore === true,
          offset: dueResponse.data.offset || 0,
          nextCursor: dueResponse.data.nextCursor || '',
          statusCounts: dueResponse.data.statusCounts || null,
        },
      }));
      setDueIssues(dueResponse.data.dataIssues || []);
    } catch (error) {
      if (!isCanceled(error) && requestId === dueRequestRef.current[viewName]) {
        setDueError(error.response?.data?.message || 'Could not load this customer list.');
      }
      if (throwOnError) throw error;
    } finally {
      if (requestId === dueRequestRef.current[viewName]) {
        setDueLoading(false);
        setDueLoadingMore((current) => ({ ...current, [viewName]: false }));
      }
      if (append) dueLoadMoreRef.current[viewName] = false;
    }
  }, [dueSearch, accordionDueCategoryFilter, accordionRepairTypeFilter, serviceListFilters]);

  async function loadMoreDueData() {
    const page = duePageInfo[activeView];
    if (dueLoadingMore[activeView] || !page?.hasMore) return;
    await loadDueData(activeView, {
      offset: page.offset + 50,
      cursor: page.nextCursor || '',
      append: true,
    });
  }

  function openDueList(viewName) {
    if ((viewName === 'Free Service' && !canAccessFreeService) || (viewName === 'Warranty' && !canAccessWarranty)) return;
    setDueAppliedFilters((current) => ({ ...current, [viewName]: '' }));
    setActiveView(viewName);
    setCustomersMenuOpen(true);
    setDueSearch('');
    setAccordionDueCategoryFilter('');
    setAccordionRepairTypeFilter('');
    setServiceListFilters(viewName === 'Free Service' ? { graceStatus: 'active' } : {});
    setDueRecords([]);
    setDueIssues([]);
    setDuePageInfo((current) => ({ ...current, [viewName]: { total: 0, hasMore: false, offset: 0 } }));
    setCustomerPanel({ customerId: null, mode: 'options' });
    setCallError('');
    setCallMessage('');
  }

  async function openDueCustomer(record, mode, callOrigin = '') {
    let customer = customers.find((entry) => entry.id === record.customerId);
    setDueError('');
    if (mode === 'call') {
      if (!customer) {
        try {
          const response = await api.get(`/customers/${encodeURIComponent(record.customerId)}`);
          customer = response.data.customer;
          if (customer) setCustomers((current) => [customer, ...current.filter((entry) => entry.id !== customer.id)]);
        } catch (error) {
          setDueError(error.response?.status === 404 ? 'This customer is not available. Reload the list and try again.' : error.response?.data?.message || 'Could not load this customer.');
          return;
        }
      }
      if (!customer) {
        setDueError('This customer is not available. Reload the list and try again.');
        return;
      }
      startCall(customer, record.vehicleId, {
        callSource: record.callSource || dueViews[activeView]?.callSource || 'SERVICE',
        milestoneId: record.milestoneId || '',
        callOrigin,
        originRecordId: callOrigin === 'FREE_SERVICE' ? record.recordId || '' : callOrigin ? record.id || '' : '',
        expectedCohortKey: callOrigin === 'SIX_MONTH' || callOrigin === 'ONE_YEAR' ? record.serviceCohortKey || '' : '',
        originalVehicleLabel: [record.model, record.registrationNumber, record.vin].filter(Boolean).join(' / '),
      });
    } else await openCustomerProfile({ ...record, ...(customer || {}) }, record);
  }

  function loadCustomerProfile(customerId) {
    // Opening a profile also changes the route, which triggers a second load; share the in-flight request.
    const inFlight = customerProfileRequestRef.current;
    if (customerId && inFlight.customerId === customerId && inFlight.promise) return inFlight.promise;
    const requestId = inFlight.id + 1;
    const request = { id: requestId, customerId, promise: null };
    customerProfileRequestRef.current = request;
    request.promise = runCustomerProfileLoad(customerId, () => customerProfileRequestRef.current.id === requestId)
      .finally(() => {
        if (customerProfileRequestRef.current.id === requestId) request.promise = null;
      });
    return request.promise;
  }

  async function runCustomerProfileLoad(customerId, isCurrent) {
    if (!customerId) {
      setCustomerProfileError('This customer does not have a profile linked to the CRM.');
      setCustomerProfileLoading(false);
      return;
    }
    setCustomerProfileLoading(true);
    setCustomerProfileError('');
    setCustomerProfile(null);
    setCustomerProfileTab('service');
    setExpandedServiceVisit(null);
    setCustomerPanel({ customerId, mode: 'profile' });
    setCallLogs([]);
    setCallLogsLoading(true);
    const [customerResult, callLogResult] = await Promise.allSettled([
      api.get(`/customers/${encodeURIComponent(customerId)}`),
      api.get(`/call-logs?customerId=${encodeURIComponent(customerId)}`),
    ]);
    if (!isCurrent()) return;
    if (customerResult.status === 'fulfilled') {
      const matchedCustomer = customerResult.value.data.customer;
      if (matchedCustomer) {
        setCustomerProfile({ ...matchedCustomer, customerId });
      } else {
        setCustomerProfileError('This customer is not available to your account.');
      }
    } else if (customerResult.reason.response?.status === 404) {
      setCustomerProfileError('This customer is not available to your account.');
    } else {
      setCustomerProfileError(customerResult.reason.response?.data?.message || 'Could not load this customer profile.');
    }
    if (callLogResult.status === 'fulfilled') {
      setCallLogs(callLogResult.value.data.callLogs || []);
    } else {
      setCustomerProfileError((current) => current || callLogResult.reason.response?.data?.message || 'Could not load call history.');
    }
    setCustomerProfileLoading(false);
    setCallLogsLoading(false);
  }

  async function showNavigationProfile(customer) {
    const customerId = customer.id;
    const requestId = customerProfileRequestRef.current.id + 1;
    customerProfileRequestRef.current = { id: requestId, customerId, promise: null };
    setCustomerProfile({ ...customer, customerId });
    setCustomerProfileLoading(false);
    setCustomerProfileError('');
    setCustomerProfileTab('service');
    setExpandedServiceVisit(null);
    setCustomerPanel({ customerId, mode: 'profile' });
    setCallLogs([]);
    setCallLogsLoading(true);
    try {
      const { data } = await api.get(`/call-logs?customerId=${encodeURIComponent(customerId)}`);
      if (customerProfileRequestRef.current.id === requestId) setCallLogs(data.callLogs || []);
    } catch (error) {
      if (customerProfileRequestRef.current.id === requestId) {
        setCustomerProfileError(error.response?.data?.message || 'Could not load call history.');
      }
    } finally {
      if (customerProfileRequestRef.current.id === requestId) setCallLogsLoading(false);
    }
  }

  function clearNavigationProfile() {
    customerProfileRequestRef.current = { id: customerProfileRequestRef.current.id + 1, customerId: null, promise: null };
    setCustomerProfile(null);
    setCustomerProfileLoading(false);
    setCallLogs([]);
    setCallLogsLoading(false);
  }

  async function saveCustomerProfile(profileFields) {
    if (!customerProfile?.id) throw new Error('Customer profile is not loaded.');
    setCustomerProfileSaving(true);
    try {
      const response = await api.patch(`/customers/${encodeURIComponent(customerProfile.id)}/profile`, profileFields);
      const savedCustomer = response.data.customer;
      setCustomerProfile((current) => current && current.id === savedCustomer.id
        ? {
          ...current,
          ...savedCustomer,
          name: savedCustomer.fullName,
          customerName: savedCustomer.fullName,
          mobile: savedCustomer.mobileNumber,
          customerId: current.customerId || current.id,
        }
        : current);
      setCustomers((current) => current.map((customer) => customer.id === savedCustomer.id
        ? {
          ...customer,
          ...savedCustomer,
          name: savedCustomer.fullName,
          customerName: savedCustomer.fullName,
          mobile: savedCustomer.mobileNumber,
        }
        : customer));
      return savedCustomer;
    } finally {
      setCustomerProfileSaving(false);
    }
  }

  async function openCustomerProfile(customer, listRecord = null) {
    const hasCustomerId = Boolean(customer.customerId || (!Object.hasOwn(customer, 'customerId') && customer.id));
    const customerId = customer.customerId || (!Object.hasOwn(customer, 'customerId') ? customer.id : null);
    if (!hasCustomerId || !customerId) {
      const message = 'This master-list record is not linked to a customer profile.';
      if (activeView === 'Master list') setMasterListError(message);
      else setCallError(message);
      return;
    }
    setMasterListError('');
    setCustomerProfileError('');
    setCustomerProfileVehicleId(customer.vehicleId || '');
    const filters = activeView in followUpViews
      ? {
        search: followUpSearch,
        followUpDateFilters,
        serviceListFilters,
      }
      : activeView === 'Master list'
        ? {
          search: masterListSearch,
          creId: masterListCreFilter,
          dueCategory: masterListDueFilter,
          repairType: masterListRepairFilter,
          contactStatus: masterListContactFilter,
          ccmId: ['ADMIN', 'GM'].includes(currentRole) ? masterListTeam : '',
        }
        : {
          search: dueSearch,
          dueCategory: accordionDueCategoryFilter,
          repairType: accordionRepairTypeFilter,
          serviceListFilters,
        };
    const origin = activeView === 'Master list' && Object.values(masterDateFilters).some(Boolean)
      ? null : customerListOrigin(activeView, listRecord, filters);
    navigate(`/customers/${encodeURIComponent(customerId)}`, origin ? { state: { listOrigin: origin, profileBackSteps: 1 } } : undefined);
    await loadCustomerProfile(customerId);
  }

  async function moveCustomerNavigation(direction) {
    if (!customerNavigation || customerNavigation.routeKey !== location.key
      || customerNavigationBusyRef.current) return;
    customerNavigationBusyRef.current = true;
    const routeKey = location.key;
    setCustomerNavigation((current) => ({ ...current, loading: true, error: '' }));
    clearNavigationProfile();
    try {
      const { data } = await api.post(`/customer-navigation/${direction}`, {
        token: customerNavigation.token,
        fromPosition: customerNavigation.position,
        fromCustomerId: activeRoute.customerId,
        expectedVersion: customerNavigation.version,
      });
      if (customerNavigationRouteRef.current !== routeKey) return;
      if (typeof data.customer?.id !== 'string' || typeof data.hasPrevious !== 'boolean'
        || typeof data.hasNext !== 'boolean' || !Number.isSafeInteger(data.position)
        || typeof data.version !== 'string') throw new Error('Invalid navigation response.');
      pendingNavigationRef.current = { token: customerNavigation.token, data };
      setCustomerProfileVehicleId(data.vehicleId || '');
      showNavigationProfile(data.customer);
      navigate(`/customers/${encodeURIComponent(data.customer.id)}`, {
        state: {
          listOrigin: location.state.listOrigin,
          navigationToken: customerNavigation.token,
          navigationPosition: data.position,
          profileBackSteps: (Number.isSafeInteger(location.state.profileBackSteps) && location.state.profileBackSteps > 0
            ? location.state.profileBackSteps : 1) + 1,
        },
      });
    } catch (error) {
      if (customerNavigationRouteRef.current === routeKey) {
        clearNavigationProfile();
        setCustomerNavigation((current) => current && (
          [401, 403, 404, 409, 410].includes(error.response?.status)
            ? { routeKey, loading: false, error: error.response?.data?.message || 'Customer navigation is unavailable.' }
            : { ...current, loading: false, error: error.response?.data?.message || 'Could not navigate to this customer.' }
        ));
      }
    } finally {
      customerNavigationBusyRef.current = false;
    }
  }

  function callFromFollowUp(followUp, vehicleId) {
    openDueCustomer({
      customerId: followUp.customer.id,
      vehicleId: followUp.vehicleId || vehicleId,
      callSource: followUp.source,
      milestoneId: followUp.milestoneId || '',
    }, 'call');
  }

  async function submitCall(event) {
    event.preventDefault();
    const alreadyServiced = callForm.outcome === 'ALREADY_SERVICED';
    if (alreadyServiced && (!['MASTER', 'SIX_MONTH', 'ONE_YEAR', 'FREE_SERVICE', 'PROFILE'].includes(callForm.callOrigin)
      || !callForm.vehicleId || callForm.nextAction !== 'none'
      || (callForm.callOrigin !== 'PROFILE' && (!callForm.originalVehicleId
        || callForm.vehicleId !== callForm.originalVehicleId || !callForm.originRecordId))
      || (callForm.callOrigin === 'FREE_SERVICE' && !callForm.milestoneId)
      || (['SIX_MONTH', 'ONE_YEAR'].includes(callForm.callOrigin) && !callForm.expectedCohortKey))) {
      setCallError('Already Serviced requires a vehicle and, for list calls, the original list record. It cannot include a follow-up or appointment.');
      return;
    }
    setCallSaving(true);
    setCallError('');
    setCallMessage('');
    const scheduledAt = callForm.scheduledAt ? new Date(callForm.scheduledAt).toISOString() : undefined;
    const outcome = callForm.nextAction === 'followup' ? 'FOLLOW_UP_LATER' : callForm.nextAction === 'appointment' ? 'APPOINTMENT_SET' : callForm.outcome;
    let callSaved = false;
    try {
      const response = await api.post('/call-logs', {
        customerId: callForm.customerId,
        vehicleId: callForm.vehicleId || undefined,
        outcome,
        callSource: callForm.callSource || 'SERVICE',
        milestoneId: callForm.milestoneId || undefined,
        notes: callForm.notes || undefined,
        followUpAt: callForm.nextAction === 'followup' ? scheduledAt : undefined,
        ...(alreadyServiced ? {
          callOrigin: callForm.callOrigin,
          ...(callForm.callOrigin !== 'PROFILE' ? { originRecordId: callForm.originRecordId } : {}),
          ...(['SIX_MONTH', 'ONE_YEAR'].includes(callForm.callOrigin) ? { expectedCohortKey: callForm.expectedCohortKey } : {}),
        } : callForm.callOrigin === 'PROFILE' ? { callOrigin: 'PROFILE' } : {}),
      });
      callSaved = true;
      setCallLogs((current) => [response.data.callLog, ...current]);
      if (callForm.callOrigin === 'PROFILE' && callForm.vehicleId) {
        masterListAppliedFiltersRef.current = '';
        setDueAppliedFilters({});
        setFollowUpAppliedFilters({});
      }
      if (callForm.nextAction === 'appointment') {
        const appointmentPayload = {
          customerId: callForm.customerId,
          vehicleId: callForm.vehicleId || undefined,
          scheduledAt,
          ...(callForm.callSource === 'SERVICE' && callForm.vehicleId
            ? { serviceCallId: response.data.callLog.id } : {}),
        };
        let appointmentResponse;
        try {
          appointmentResponse = await api.post('/appointments', appointmentPayload);
        } catch (error) {
          if ((error.response && error.response.status < 500) || !appointmentPayload.serviceCallId) throw error;
          appointmentResponse = await api.post('/appointments', appointmentPayload);
        }
        const created = appointmentResponse.data.appointment;
        insertAppointmentIfVisible({
          id: created.id,
          customer: created.customer?.fullName || created.customerName,
          customerId: created.customerId,
          vehicle: created.vehicle?.model || created.vehicleName,
          vehicleId: created.vehicleId,
          scheduledAt: created.scheduledAt,
          status: created.status,
          assigneeName: currentUser?.name,
        });
      }
      if (activeView === 'Master list') {
        try {
          const [, summaryResponse] = await Promise.all([
            refreshMasterList({
              search: masterListSearch,
              creId: masterListCreFilter,
              dueCategory: masterListDueFilter,
              repairType: masterListRepairFilter,
              contactStatus: masterListContactFilter,
              ...masterDateFilters,
            }, { throwOnError: true, fresh: alreadyServiced }),
            api.get('/dashboard/summary'),
          ]);
          setDashboardData(summaryResponse.data);
        } catch (error) {
          setCallError(`Call saved, but the list or dashboard could not refresh: ${error.response?.data?.message || 'Please reload to see the latest activity.'}`);
        }
      }
      setCallMessage(callForm.nextAction === 'followup' ? 'Call saved and follow-up scheduled.' : callForm.nextAction === 'appointment' ? 'Call saved and appointment booked.' : 'Call saved.');
      setCustomerPanel({ customerId: null, mode: 'options' });
      if (activeView in followUpViews) loadFollowUps(followUpViews[activeView].source);
      else if (activeView in dueViews) {
        try {
          await loadDueData(activeView, { throwOnError: true, fresh: alreadyServiced });
        } catch (error) {
          setCallError(`Call saved, but the list could not refresh: ${error.response?.data?.message || 'Please reload to see the latest activity.'}`);
        }
      }
    } catch (error) {
      const reason = error.response?.data?.message || 'Check the details and try again.';
      const message = callSaved
        ? callForm.nextAction === 'appointment'
          ? error.response && error.response.status < 500
            ? `Call saved, but the appointment could not be booked: ${reason}`
            : 'Call saved, but the appointment result is unknown. Check the appointment list before trying again.'
          : `Call saved, but the interface could not refresh: ${reason}`
        : `Could not save the call. ${reason}`;
      setCallError(message);
      if (callSaved && callForm.callOrigin === 'PROFILE') setProfileCallNotice({ customerId: callForm.customerId, message });
      if (callSaved) setCustomerPanel({ customerId: null, mode: 'options' });
    } finally {
      setCallSaving(false);
    }
  }

  function deleteAppointment(appointment) {
    setAppointmentConfirmDelete(appointment);
  }

  async function confirmDeleteAppointment(appointment) {
    if (!appointment || appointmentDeletingId) return;
    setAppointmentDeletingId(appointment.id);
    setAppointmentError('');
    setAppointmentMessage('');
    try {
      await api.delete(`/appointments/${appointment.id}`);
      patchAppointments((current) => current.filter((entry) => entry.id !== appointment.id));
      setAppointmentMessage('Appointment deleted successfully.');
      setAppointmentConfirmDelete(null);
      setDashboardData((prev) => {
        if (!prev) return prev;
        const copy = { ...prev };
        if (copy.appointmentCount) copy.appointmentCount = Math.max(0, copy.appointmentCount - 1);
        if (copy.cre?.todayAppointments) {
          copy.cre = {
            ...copy.cre,
            todayAppointments: copy.cre.todayAppointments.filter((a) => a.id !== appointment.id),
          };
        }
        if (copy.ccm?.todayAppointments) {
          copy.ccm = {
            ...copy.ccm,
            todayAppointments: copy.ccm.todayAppointments.filter((a) => a.id !== appointment.id),
          };
        }
        if (copy.gm?.todayAppointments) {
          copy.gm = {
            ...copy.gm,
            todayAppointments: copy.gm.todayAppointments.filter((a) => a.id !== appointment.id),
          };
        }
        return copy;
      });
    } catch (error) {
      setAppointmentError(error.response?.data?.message || 'Could not delete the appointment.');
    } finally {
      setAppointmentDeletingId(null);
    }
  }

  const loadFollowUps = useCallback(async (source, { offset = 0, append = false, search = followUpSearch } = {}) => {
    const requestKey = source;
    if (append && followUpLoadMoreRef.current[requestKey]) return;
    if (append) followUpLoadMoreRef.current[requestKey] = true;
    const requestId = (followUpRequestRef.current[requestKey] || 0) + 1;
    followUpRequestRef.current[requestKey] = requestId;
    const controller = beginRequest(followUpControllerRef.current, requestKey);
    if (append) setFollowUpsLoadingMore((current) => ({ ...current, [requestKey]: true }));
    else {
      setFollowUpsLoading(true);
      setFollowUps([]);
    }
    setFollowUpError('');
    try {
      const params = new URLSearchParams({ source, limit: '50', offset: String(offset) });
      if (search.trim()) params.set('search', search.trim());
      for (const [key, value] of Object.entries(followUpDateFilters)) {
        if (value) params.set(key, value);
      }
      const sourceKind = source === 'FREE_SERVICE' ? 'free' : source === 'WARRANTY' ? 'warranty' : null;
      const supportedFilters = sourceKind === 'free'
        ? ['milestone', 'graceStatus', 'contactStatus', 'assigneeId']
        : sourceKind === 'warranty'
          ? ['contactStatus', 'assigneeId']
          : ['contactStatus'];
      for (const key of supportedFilters) {
        if (serviceListFilters[key]) params.set(key, serviceListFilters[key]);
      }
      const followUpResponse = await api.get(`/follow-ups?${params}`, { signal: controller.signal });
      if (requestId !== followUpRequestRef.current[requestKey]) return;
      if (followUpResponse.headers['x-workshop-timezone']) setWorkshopTimeZone(followUpResponse.headers['x-workshop-timezone']);
      const next = followUpResponse.data.followUps || [];
      setFollowUpsSource(source);
      setFollowUps((current) => append
        ? [...current, ...next.filter((followUp) => !current.some((existing) => existing.id === followUp.id))]
        : next);
      setFollowUpPageInfo((current) => ({
        ...current,
        [requestKey]: {
          total: followUpResponse.data.total || 0,
          hasMore: followUpResponse.data.hasMore === true,
          offset: followUpResponse.data.offset || 0,
          statusCounts: followUpResponse.data.statusCounts || null,
        },
      }));
    } catch (error) {
      if (!isCanceled(error) && requestId === followUpRequestRef.current[requestKey]) {
        setFollowUpError(error.response?.data?.message || 'Could not load follow-ups. Sign in and try again.');
      }
    } finally {
      if (requestId === followUpRequestRef.current[requestKey]) {
        setFollowUpsLoading(false);
        setFollowUpsLoadingMore((current) => ({ ...current, [requestKey]: false }));
      }
      if (append) followUpLoadMoreRef.current[requestKey] = false;
    }
  }, [followUpSearch, serviceListFilters, followUpDateFilters]);

  async function loadMoreFollowUps() {
    const key = followUpViews[activeView]?.source;
    const page = followUpPageInfo[key];
    if (followUpsLoadingMore[key] || !page?.hasMore) return;
    await loadFollowUps(key, { offset: page.offset + 50, append: true });
  }

  function openFollowUpList(viewName) {
    if ((viewName === 'Follow-up Free Service' && !canAccessFreeService) || (viewName === 'Follow-up Warranty' && !canAccessWarranty)) return;
    setFollowUpAppliedFilters((current) => ({ ...current, [followUpViews[viewName].source]: '' }));
    setActiveView(viewName);
    setFollowUpMenuOpen(true);
    setFollowUps([]);
    setFollowUpSearch('');
    for (const key of Object.keys(followUpRequestRef.current)) {
      followUpRequestRef.current[key] += 1;
      followUpControllerRef.current[key]?.abort();
    }
    setFollowUpDateFilters(todayDateFilters());
    setAccordionDueCategoryFilter('');
    setAccordionRepairTypeFilter('');
    setServiceListFilters(viewName === 'Follow-up Free Service' ? { graceStatus: 'active' } : {});
    setDueError('');
    setCustomerPanel({ customerId: null, mode: 'options' });
    setCallError('');
    setCallMessage('');
  }

  function changeFollowUpDateFilter(key, value) {
    const source = followUpViews[activeView]?.source;
    if (source) {
      followUpRequestRef.current[source] = (followUpRequestRef.current[source] || 0) + 1;
      followUpControllerRef.current[source]?.abort();
      setFollowUpAppliedFilters((current) => ({ ...current, [source]: '' }));
      setFollowUpPageInfo((current) => ({ ...current, [source]: { total: 0, hasMore: false, offset: 0 } }));
    }
    setFollowUps([]);
    setFollowUpsLoading(false);
    setFollowUpDateFilters((current) => key ? { ...current, [key]: value } : {});
  }

  async function openDashboard() {
    navigate(routeByView.Dashboard, { replace: true });
    setLoading(true);
    try {
      const summaryRes = await api.get('/dashboard/summary');
      setDashboardData(summaryRes.data);
      if (currentRole === 'CCM') {
        api.get('/notifications/quota').then((res) => setQuotaNotices(res.data)).catch(() => {});
      }
    } catch (e) {
      console.error('Failed to reload dashboard', e);
    } finally {
      setLoading(false);
    }
  }

  async function exportWorkshopPerformancePdf() {
    setExportingPdf(true);
    try {
      const now = new Date();
      const currentYear = now.getFullYear();
      const currentMonthKey = `${currentYear}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const params = new URLSearchParams({
        startMonth: `${currentYear - 1}-01`,
        endMonth: currentMonthKey,
        serviceType: workshopExportFilters?.serviceType || 'All',
        ...(workshopExportFilters || {}),
        ...(currentRole === 'CCM' ? {} : wpCcmId ? { ccmId: wpCcmId } : {}),
      });

      const response = await api.get(`/export/workshop-performance/pdf?${params}`, {
        responseType: 'blob',
      });

      const blob = new Blob([response.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const dateStr = now.toISOString().slice(0, 10);
      link.download = `Workshop_Performance_${dateStr}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (error) {
      console.error('PDF export failed:', error);
      alert(error.response?.data?.message || 'Could not export Workshop Performance PDF.');
    } finally {
      setExportingPdf(false);
    }
  }

  async function exportReportsPdf() {
    setExportingPdf(true);
    try {
      const now = new Date();
      const params = new URLSearchParams({
        year: String(wpYear),
        month: String(wpMonth),
        tzOffset: String(now.getTimezoneOffset()),
        ...(wpFranchiseId ? { franchiseId: wpFranchiseId } : {}),
        ...(wpWorkshopId ? { workshopId: wpWorkshopId } : {}),
        ...(wpCcmId ? { ccmId: wpCcmId } : {}),
        ...(wpCreId ? { creId: wpCreId } : {}),
      });

      const response = await api.get(`/export/reports/pdf?${params}`, {
        responseType: 'blob',
      });

      const blob = new Blob([response.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const dateStr = now.toISOString().slice(0, 10);
      link.download = `Reports_${dateStr}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Reports PDF export failed:', error);
      alert(error.response?.data?.message || 'Could not export Reports PDF.');
    } finally {
      setExportingPdf(false);
    }
  }

  async function loadBoard(dateKey) {
    setBoardLoading(true);
    setBoardError('');
    try {
      const response = await api.get('/performance/board', { params: dateKey ? { date: dateKey } : {} });
      setBoard(response.data);
      setBoardDate(response.data.date);
    } catch (error) {
      setBoardError(error.response?.data?.message || 'Could not load the performance board.');
    } finally {
      setBoardLoading(false);
    }
  }

  async function openPerformanceBoard() {
    setActiveView('Performance Board');
    setPerformanceMenuOpen(true);
    await loadBoard('');
  }

  async function loadPerformance(year, month, creId, freeServiceSelected, date = performanceDate, range = performanceRange, callsPage = 1) {
    setPerformanceLoading(true);
    setPerformanceError('');
    try {
      const params = new URLSearchParams({ year: String(year), month: String(month) });
      if (creId) params.set('creId', creId);
      if (date) params.set('date', date);
      params.set('range', range);
      params.set('callsPage', String(callsPage));
      const isFreeServiceCre = freeServiceSelected ?? (currentRole === 'FREE_SERVICE_CRE' || freeServiceCres.some((user) => user.id === creId));
      const response = await api.get(`/performance/${isFreeServiceCre ? 'free-service' : 'summary'}?${params}`);
      setPerformance(response.data);
    } catch (error) {
      setPerformanceError(error.response?.data?.message || 'Could not load the performance summary.');
      setPerformance(null);
    } finally {
      setPerformanceLoading(false);
    }
  }

  function changePerformancePeriod(year, month, creId = performanceCreId) {
    const now = new Date();
    const selectedYear = Number(year);
    const selectedMonth = selectedYear === now.getFullYear()
      ? Math.min(Number(month), now.getMonth() + 1)
      : Number(month);
    const lastDay = new Date(selectedYear, selectedMonth, 0).getDate();
    const selectedDay = Math.min(Number(performanceDate.slice(-2)), lastDay);
    let nextDate = `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-${String(selectedDay).padStart(2, '0')}`;
    if (nextDate > localDateKey(now)) nextDate = localDateKey(now);
    setPerformanceYear(selectedYear);
    setPerformanceMonth(selectedMonth);
    setPerformanceDate(nextDate);
    setPerformanceCallsPage(1);
    if (currentRole === 'CRE' || currentRole === 'FREE_SERVICE_CRE' || creId) {
      loadPerformance(selectedYear, selectedMonth, creId, undefined, nextDate, performanceRange, 1);
    }
    else setPerformance(null);
  }

  function changePerformanceDate(date) {
    if (!date) return;
    const [year, month] = date.split('-').map(Number);
    setPerformanceRange('day');
    setPerformanceDate(date);
    setPerformanceYear(year);
    setPerformanceMonth(month);
    setPerformanceCallsPage(1);
    if (currentRole === 'CRE' || currentRole === 'FREE_SERVICE_CRE' || performanceCreId) {
      loadPerformance(year, month, performanceCreId, undefined, date, 'day', 1);
    }
  }

  function changePerformanceRange(range) {
    setPerformanceRange(range);
    setPerformanceCallsPage(1);
    if (currentRole === 'CRE' || currentRole === 'FREE_SERVICE_CRE' || performanceCreId) {
      loadPerformance(performanceYear, performanceMonth, performanceCreId, undefined, performanceDate, range, 1);
    }
  }

  function changePerformanceCre(creId) {
    setPerformanceCreId(creId);
    setPerformanceCallsPage(1);
    if (creId) loadPerformance(performanceYear, performanceMonth, creId, undefined, performanceDate, performanceRange, 1);
    else setPerformance(null);
  }

  function changePerformanceCallsPage(page) {
    setPerformanceCallsPage(page);
    loadPerformance(performanceYear, performanceMonth, performanceCreId, undefined, performanceDate, performanceRange, page);
  }

  async function openPerformance() {
    setActiveView('Performance');
    const now = new Date();
    setPerformanceYear(now.getFullYear());
    setPerformanceMonth(now.getMonth() + 1);
    const today = localDateKey(now);
    setPerformanceDate(today);
    setPerformanceRange('day');
    setPerformanceCallsPage(1);
    if (currentRole === 'CCM') {
      let teamFreeServiceCres = freeServiceCres;
      if (allocationCres.length === 0 || freeServiceCres.length === 0) {
        try {
          const teamsResponse = await api.get('/teams');
          setAllocationCres(teamsResponse.data.cres || []);
          teamFreeServiceCres = teamsResponse.data.freeServiceCres || [];
          setFreeServiceCres(teamFreeServiceCres);
        } catch (error) {
          setPerformanceError(error.response?.data?.message || 'Could not load your CRE team.');
        }
      }
      if (performanceCreId) {
        await loadPerformance(
          now.getFullYear(),
          now.getMonth() + 1,
          performanceCreId,
          teamFreeServiceCres.some((user) => user.id === performanceCreId),
          today,
          'day',
        );
      }
      else setPerformance(null);
      return;
    }
    await loadPerformance(now.getFullYear(), now.getMonth() + 1, '', undefined, today, 'day');
  }

  async function changeFollowUpStatus(followUpId, status) {
    setFollowUpError('');
    try {
      await api.patch(`/follow-ups/${followUpId}/status`, { status });
      setFollowUps((current) => current.filter((followUp) => followUp.id !== followUpId));
    } catch (error) {
      setFollowUpError(error.response?.data?.message || 'Could not update follow-up.');
    }
  }

  async function loadAppointmentWindow(window) {
    const state = appointmentRangeRef.current;
    const controller = beginRequest(appointmentRequestRef.current, 'window');
    state.requestedKey = window.key;
    state.inFlight = true;
    setAppointmentsLoading(true);
    setAppointmentError('');
    try {
      const { rows, truncated } = await fetchAppointmentWindow(api.get.bind(api), window, { signal: controller.signal });
      state.loaded = window;
      setAppointments(rows);
      if (truncated) setAppointmentError('This date range has more appointments than can be shown. Showing the earliest ones.');
    } catch (error) {
      if (isCanceled(error)) return;
      state.requestedKey = null;
      setAppointmentError(error.response?.data?.message || 'Could not load appointments. Sign in and try again.');
    } finally {
      if (appointmentRequestRef.current.window === controller) {
        state.inFlight = false;
        setAppointmentsLoading(false);
      }
    }
  }

  loadAppointmentWindowRef.current = loadAppointmentWindow;

  async function openAppointments() {
    setActiveView('Appointments');
    await loadAppointmentWindow(appointmentWindowFor([...weekDays.map((day) => day.key), selectedDay]));
  }

  // After a write the visible range is patched in place instead of refetched. A load already in flight is
  // restarted so its older response cannot overwrite the change.
  function patchAppointments(change) {
    const state = appointmentRangeRef.current;
    if (state.inFlight) {
      loadAppointmentWindow(appointmentWindowFor([...weekDays.map((day) => day.key), selectedDay]));
      return;
    }
    setAppointments(change);
  }

  function insertAppointmentIfVisible(entry) {
    const state = appointmentRangeRef.current;
    if (!state.inFlight && !isInWindow(state.loaded, entry.scheduledAt)) return;
    patchAppointments((current) => (current.some((existing) => existing.id === entry.id)
      ? current
      : [...current, entry].sort((left, right) => new Date(left.scheduledAt) - new Date(right.scheduledAt))));
  }

  async function openAllocations() {
    setActiveView('Allocations');
    setAllocationSearch('');
    setAllocationsLoading(true);
    setAllocationError('');
    setMasterListError('');
    try {
      const requests = [api.get('/call-list?limit=50&offset=0')];
      if (['ADMIN', 'GM', 'CCM'].includes(String(currentUser?.role || '').toUpperCase())) requests.push(api.get('/teams'));
      if (currentRole === 'CCM') requests.push(api.get('/allocations/pending-redistribution'));
      const [recordsResponse, teamResponse, pendingResponse] = await Promise.all(requests);
      setCalls(recordsResponse.data.records || []);
      setMasterListPageInfo({
        total: recordsResponse.data.total || 0,
        hasMore: recordsResponse.data.hasMore === true,
        offset: recordsResponse.data.offset || 0,
      });
      setAllocationCres(teamResponse?.data?.cres || []);
      setMasterListCcms(teamResponse?.data?.ccms || []);
      setPendingRedistribution(pendingResponse?.data || { pendingCustomers: 0, activeCreCount: 0 });
    } catch (error) {
      setAllocationError(error.response?.data?.message || 'Could not load allocations. Sign in and try again.');
    } finally {
      setAllocationsLoading(false);
    }
  }

  async function loadMoreAllocationRecords() {
    if (masterListLoadingMore || !masterListPageInfo.hasMore) return;
    setMasterListLoadingMore(true);
    try {
      const offset = masterListPageInfo.offset + 50;
      const response = await api.get(`/call-list?limit=50&offset=${offset}`);
      setCalls((current) => [
        ...current,
        ...(response.data.records || []).filter((record) => !current.some((existing) => existing.id === record.id)),
      ]);
      setMasterListPageInfo({
        total: response.data.total || 0,
        hasMore: response.data.hasMore === true,
        offset: response.data.offset || 0,
      });
    } catch (error) {
      setAllocationError(error.response?.data?.message || 'Could not load more allocation records.');
    } finally {
      setMasterListLoadingMore(false);
    }
  }

  async function allocatePendingCustomers() {
    setAllocationSaving(true);
    setAllocationError('');
    setAllocationMessage('');
    try {
      const response = await api.post('/allocations/pending-redistribution/allocate');
      const [recordsResponse, pendingResponse] = await Promise.all([
        api.get('/call-list?limit=50&offset=0'),
        api.get('/allocations/pending-redistribution'),
      ]);
      setCalls(recordsResponse.data.records || []);
      setMasterListPageInfo({
        total: recordsResponse.data.total || 0,
        hasMore: recordsResponse.data.hasMore === true,
        offset: recordsResponse.data.offset || 0,
      });
      setPendingRedistribution(pendingResponse.data || { pendingCustomers: 0, activeCreCount: 0 });
      setAllocationMessage(response.data.assignedCustomers
        ? `${response.data.assignedCustomers} pending customer${response.data.assignedCustomers === 1 ? '' : 's'} allocated among your active CREs.`
        : 'There are no pending customers to allocate.');
    } catch (error) {
      setAllocationError(error.response?.data?.message || 'Could not allocate pending customers. The pending queue was retained; try again.');
      if (error.response?.data?.pendingCustomers !== undefined) {
        setPendingRedistribution((current) => ({ ...current, ...error.response.data }));
      }
    } finally {
      setAllocationSaving(false);
    }
  }

  async function submitAllocation(event) {
    event.preventDefault();
    setAllocationSaving(true);
    setAllocationError('');
    setAllocationMessage('');
    try {
      await api.post('/allocations', allocationForm);
      const recordsResponse = await api.get('/call-list?limit=50&offset=0');
      setCalls(recordsResponse.data.records || []);
      setMasterListPageInfo({
        total: recordsResponse.data.total || 0,
        hasMore: recordsResponse.data.hasMore === true,
        offset: recordsResponse.data.offset || 0,
      });
      setAllocationForm({ vehicleId: '', creId: '', serviceType: '', category: '' });
      setAllocationFormOpen(false);
      setAllocationMessage('Vehicle assigned.');
    } catch (error) {
      setAllocationError(error.response?.data?.message || 'Could not assign vehicle. Check the details and try again.');
    } finally {
      setAllocationSaving(false);
    }
  }

  async function refreshImportHistory(ccmId = importHistoryCcmId) {
    const requestId = ++importHistoryRequestRef.current;
    const params = currentRole === 'ADMIN' && ccmId ? { ccmId } : {};
    const response = await api.get('/imports/history', { params });
    if (requestId !== importHistoryRequestRef.current) return response;
    setImports(response.data.imports || []);
    setImportsHasMore(Boolean(response.data.hasMore));
    setImportsNextCursor(response.data.nextCursor || null);
    return response;
  }

  async function loadMoreImportHistory() {
    if (!importsHasMore || !importsNextCursor || importsMoreLoading) return;
    const requestId = importHistoryRequestRef.current;
    setImportsMoreLoading(true);
    setImportError('');
    try {
      const params = {
        ...(currentRole === 'ADMIN' && importHistoryCcmId ? { ccmId: importHistoryCcmId } : {}),
        cursor: importsNextCursor,
      };
      const response = await api.get('/imports/history', { params });
      if (requestId !== importHistoryRequestRef.current) return;
      const nextImports = response.data.imports || [];
      setImports((current) => {
        const existingIds = new Set(current.map(({ id }) => id));
        return current.concat(nextImports.filter(({ id }) => !existingIds.has(id)));
      });
      setImportsHasMore(Boolean(response.data.hasMore));
      setImportsNextCursor(response.data.nextCursor || null);
    } catch (error) {
      setImportError(error.response?.data?.message || 'Could not load more import history.');
    } finally {
      setImportsMoreLoading(false);
    }
  }

  async function changeImportHistoryCcm(ccmId) {
    setImportHistoryCcmId(ccmId);
    setImportsLoading(true);
    setImportError('');
    try {
      await refreshImportHistory(ccmId);
    } catch (error) {
      setImportError(error.response?.data?.message || 'Could not filter import history.');
    } finally {
      setImportsLoading(false);
    }
  }

  async function openImports() {
    setActiveView('Imports');
    setImportsLoading(true);
    setImportError('');
    try {
      const requests = [refreshImportHistory()];
      if (['ADMIN', 'GM'].includes(String(currentUser?.role || '').toUpperCase())) {
        requests.push(api.get('/teams'));
      }
      if (String(currentUser?.role || '').toUpperCase() === 'ADMIN') {
        requests.push(api.get('/users'));
      }
      const [, teamsResponse, usersResponse] = await Promise.all(requests);
      if (teamsResponse) {
        const ccms = teamsResponse.data.ccms || [];
        setMasterListCcms(ccms);
        if (!ccms.some((ccm) => ccm.ccmId === importCcmId)) setImportCcmId(ccms.length === 1 ? ccms[0].ccmId : '');
      } else if (String(currentUser?.role || '').toUpperCase() === 'CCM') {
        setImportCcmId(currentUser?.ccmId || '');
      }
      if (usersResponse) {
        setImportHistoryCcms((usersResponse.data.users || []).filter((user) => user.role === 'CCM'));
      }
    } catch (error) {
      setImportError(error.response?.data?.message || 'Could not load import history. Sign in and try again.');
    } finally {
      setImportsLoading(false);
    }
  }

  async function submitImport(event) {
    event.preventDefault();
    if (!importFile) {
      setImportError('Choose a CSV file to import.');
      return;
    }
    if (importFile.size > 1_800_000) {
      setImportError('CSV file must be smaller than 1.8 MB.');
      return;
    }

    setImportUploading(true);
    setImportError('');
    setImportMessage('');
    setImportResult(null);
    try {
      const response = await api.post('/imports/repair-orders', {
        fileName: importFile.name,
        content: await importFile.text(),
        ccmId: importCcmId || undefined,
      }, {
        headers: { 'Idempotency-Key': importRequestKeyRef.current || (importRequestKeyRef.current = window.crypto.randomUUID()) },
      });
      setImportResult(response.data);
      setImportFile(null);
      importRequestKeyRef.current = null;
      const [, callListResponse] = await Promise.all([
        refreshImportHistory(),
        api.get('/call-list?limit=50&offset=0'),
      ]);
      setCalls(callListResponse.data.records || []);
      setMasterListPageInfo({
        total: callListResponse.data.total || 0,
        hasMore: callListResponse.data.hasMore === true,
        offset: callListResponse.data.offset || 0,
      });
    } catch (error) {
      setImportError(error.response?.data?.message || 'Import failed. Review the file and try again.');
    } finally {
      setImportUploading(false);
    }
  }

  async function rollbackImport(batch) {
    if (!batch || importRollbackSaving) return;
    setImportRollbackSaving(true);
    setImportRollbackError('');
    setImportMessage('');
    let rollbackCommitted = false;
    try {
      const response = await api.delete(`/imports/${encodeURIComponent(batch.id)}`);
      rollbackCommitted = response.data.status === 'rolled_back';
      if (!rollbackCommitted) throw new Error('The server did not confirm the rollback.');
      importRequestKeyRef.current = null;
      setImportRollbackBatch(null);
      setImportMessage(`Import ${batch.fileName} was rolled back successfully. Reversed ${response.data.reversedChanges} recorded changes.`);
      const [, callListResponse, customersResponse] = await Promise.all([
        refreshImportHistory(),
        api.get('/call-list?limit=50&offset=0'),
        api.get(`/customers?limit=${CUSTOMER_PAGE_SIZE}&offset=0`),
      ]);
      setCalls(callListResponse.data.records || []);
      setMasterListPageInfo({
        total: callListResponse.data.total || 0,
        hasMore: callListResponse.data.hasMore === true,
        offset: callListResponse.data.offset || 0,
      });
      setCustomers(customersResponse.data.customers || []);
      setCustomersPageInfo({ total: customersResponse.data.total || 0, hasMore: customersResponse.data.hasMore === true });
      await refreshDashboardSummary();
      await openUserManagement();
    } catch (error) {
      const message = error.response?.data?.message || 'Could not refresh data after rollback.';
      if (rollbackCommitted) {
        setImportMessage(`Rollback committed, but some interface data could not refresh: ${message}`);
      } else {
        setImportRollbackError(message);
      }
    } finally {
      setImportRollbackSaving(false);
    }
  }

  async function recoverImport(batch) {
    if (!batch || importRecoverySaving) return;
    setImportRecoverySaving(true);
    setImportError('');
    setImportMessage('');
    try {
      const response = await api.post(`/imports/${encodeURIComponent(batch.id)}/recover`);
      await openImports();
      setImportMessage(response.data.message);
    } catch (error) {
      const message = error.response?.data?.message || 'Could not recover this import.';
      await openImports();
      setImportError(message);
    } finally {
      setImportRecoverySaving(false);
    }
  }

  async function openPermanentDeletionPreview(batch) {
    if (!batch || permanentDeletionPreviewLoading || permanentDeletionSaving) return;
    setPermanentDeletionPreviewLoading(true);
    setPermanentDeletionError('');
    try {
      const response = await api.get(`/imports/${encodeURIComponent(batch.id)}/permanent-deletion/preview`);
      setPermanentDeletion({ batch, preview: response.data });
    } catch (error) {
      setPermanentDeletionError(error.response?.data?.message || 'Could not prepare the permanent-deletion preview.');
    } finally {
      setPermanentDeletionPreviewLoading(false);
    }
  }

  async function confirmPermanentDeletion() {
    if (!permanentDeletion || permanentDeletionSaving) return;
    setPermanentDeletionSaving(true);
    setPermanentDeletionError('');
    setImportMessage('');
    let deletionCommitted = false;
    try {
      const response = await api.delete(
        `/imports/${encodeURIComponent(permanentDeletion.batch.id)}/permanent-deletion`,
        { data: { confirmationToken: permanentDeletion.preview.confirmationToken } },
      );
      deletionCommitted = response.data.status === 'permanently_deleted';
      if (!deletionCommitted) throw new Error('The server did not confirm permanent deletion.');
      setPermanentDeletion(null);
      const { summary } = response.data;
      const recordsChanged = summary.totalRecordsDeleted
        + summary.existingRecordsRestored
        + summary.existingRecordsRebased;
      const retainedPhysicalVehicleIds = summary.physicalVehicleIdentitiesRetained
        .map(({ id, vin }) => vin || id)
        .join(', ');
      setImportMessage(recordsChanged === 0
        ? `Import ${permanentDeletion.batch.fileName} was marked permanently deleted; no business records were changed.`
        : `Import ${permanentDeletion.batch.fileName} reversed: ${summary.totalRecordsDeleted} records deleted, ${summary.existingRecordsRestored} restored, ${summary.existingRecordsRebased} rebased, ${summary.recordsPreserved} preserved. PhysicalVehicle identities retained: ${retainedPhysicalVehicleIds || 'none'}.`);
      const [, callListResponse, customersResponse] = await Promise.all([
        refreshImportHistory(),
        api.get('/call-list?limit=50&offset=0'),
        api.get(`/customers?limit=${CUSTOMER_PAGE_SIZE}&offset=0`),
      ]);
      setCalls(callListResponse.data.records || []);
      setMasterListPageInfo({
        total: callListResponse.data.total || 0,
        hasMore: callListResponse.data.hasMore === true,
        offset: callListResponse.data.offset || 0,
      });
      setCustomers(customersResponse.data.customers || []);
      setCustomersPageInfo({ total: customersResponse.data.total || 0, hasMore: customersResponse.data.hasMore === true });
      await refreshDashboardSummary();
      await openUserManagement();
    } catch (error) {
      const message = error.response?.data?.message || 'Could not complete permanent deletion.';
      if (deletionCommitted) {
        setImportMessage(`Permanent deletion committed, but some interface data could not refresh: ${message}`);
      } else {
        setPermanentDeletionError(message);
      }
    } finally {
      setPermanentDeletionSaving(false);
    }
  }

  function downloadImportTemplate() {
    const headers = [
      'S NO', 'Repair Order No', 'R/O Date', 'Closing Date', 'G.P Date', 'Work Type',
      'Status', 'Service Advisor', 'Vehicle VIN', 'Reg No', 'Model', 'Mileage',
      'Sale Dealer', 'Sale Date', 'UC Sale Dealer', 'UC Sale Date', 'Customer Name',
      'Address', 'E-mail', 'City', 'PIN', 'Mobile', 'Office', 'Tech.',
      'Special Msg.', 'Visit Type', 'Demands',
    ];
    const file = new Blob([`${headers.join(',')}\n`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'repair-orders-template.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  function getMasterDetailLabel(key) {
    return masterCsvLabels[key] || key
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/^./, (character) => character.toUpperCase());
  }

  async function submitAppointment(event) {
    event.preventDefault();
    setAppointmentSaving(true);
    setAppointmentError('');
    setAppointmentMessage('');
    try {
      const response = await api.post('/appointments', {
        ...(currentRole === 'FREE_SERVICE_CRE'
          ? { customerName: appointmentForm.customerName, vehicleName: appointmentForm.vehicleName || undefined }
          : { customerId: appointmentForm.customerId }),
        vehicleId: appointmentForm.vehicleId || undefined,
        scheduledAt: new Date(appointmentForm.scheduledAt).toISOString(),
      });
      const created = response.data.appointment;
      insertAppointmentIfVisible({
        id: created.id,
        customer: created.customer?.fullName || created.customerName,
        customerId: created.customerId,
        vehicle: created.vehicle?.model || created.vehicleName,
        vehicleId: created.vehicleId,
        scheduledAt: created.scheduledAt,
        date: new Date(created.scheduledAt).toISOString().slice(0, 10),
        time: new Date(created.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        status: created.status,
        confirmationCall: created.confirmationCall,
      });
      setAppointmentForm({ customerId: '', vehicleId: '', customerName: '', vehicleName: '', scheduledAt: '' });
      setAppointmentFormOpen(false);
      setAppointmentMessage('Appointment booked.');
    } catch (error) {
      setAppointmentError(error.response?.data?.message || 'Could not book appointment. Check the details and try again.');
    } finally {
      setAppointmentSaving(false);
    }
  }

  async function changeAppointmentStatus(appointmentId, status) {
    setAppointmentError('');
    try {
      await api.patch(`/appointments/${appointmentId}`, { status });
      patchAppointments((current) => current.map((appointment) =>
        appointment.id === appointmentId ? { ...appointment, status } : appointment,
      ));
    } catch (error) {
      setAppointmentError(error.response?.data?.message || 'Could not update appointment status.');
    }
  }

  function updateCustomerField(field, value) {
    setCustomerForm((current) => ({ ...current, [field]: value }));
  }

  function updateVehicleField(index, field, value) {
    setCustomerForm((current) => ({
      ...current,
      vehicles: current.vehicles.map((vehicle, vehicleIndex) =>
        vehicleIndex === index ? { ...vehicle, [field]: value } : vehicle,
      ),
    }));
  }

  async function submitCustomer(event) {
    event.preventDefault();
    setCustomerSaving(true);
    setCustomerError('');
    setCustomerMessage('');

    const payload = {
      fullName: customerForm.fullName,
      mobileNumber: customerForm.mobileNumber || undefined,
      email: customerForm.email || undefined,
      ccmId: customerForm.ccmId || undefined,
      vehicles: customerForm.vehicles
        .filter((vehicle) => vehicle.vin.trim())
        .map((vehicle) => ({
          vin: vehicle.vin,
          registrationNumber: vehicle.registrationNumber || undefined,
          model: vehicle.model || undefined,
          year: vehicle.year || undefined,
        })),
    };

    try {
      const response = await api.post('/customers', payload);
      const created = response.data.customer;
      setCustomers((current) => [{
        ...created,
        name: created.fullName,
        mobile: created.mobileNumber,
        vehicleCount: created.vehicles?.length || 0,
      }, ...current]);
      setCustomerForm({
        fullName: '',
        mobileNumber: '',
        email: '',
        ccmId: '',
        vehicles: [{ vin: '', registrationNumber: '', model: '', year: '' }],
      });
      setCustomerFormOpen(false);
      setCustomerMessage('Customer record created.');
    } catch (error) {
      setCustomerError(error.response?.data?.message || 'Could not create customer. Check the details and try again.');
    } finally {
      setCustomerSaving(false);
    }
  }

  const canCreateCustomer = ['ADMIN', 'GM', 'CCM'].includes(String(currentUser?.role || '').toUpperCase());
  const canImport = canCreateCustomer;
  const allocationVehicles = allocationPicker.customers.flatMap((customer) => (customer.vehicles || []).map((vehicle) => ({
    ...vehicle,
    customerName: customer.name || customer.fullName,
    customerCcmId: customer.ccmId,
  })));
  const selectedAllocationVehicle = allocationVehicles.find((vehicle) => vehicle.id === allocationForm.vehicleId);
  const allocationTeamId = selectedAllocationVehicle?.ccmId || selectedAllocationVehicle?.customerCcmId;
  const canAccessFreeService = currentRole !== 'CRE' || currentUser?.freeServiceEnabled === true;
  const canAccessWarranty = currentRole !== 'CRE' || currentUser?.warrantyEnabled === true;
  const viewingFreeServicePerformance = currentRole === 'FREE_SERVICE_CRE' || freeServiceCres.some((user) => user.id === performanceCreId);
  const displayedImports = currentRole === 'ADMIN' && importHistoryCcmId
    ? imports.filter((batch) => batch.ccmId === importHistoryCcmId)
    : imports;
  const performanceDateLabel = performanceRange === 'month'
    ? `${monthOptions[performanceMonth - 1]} ${performanceYear}`
    : new Date(`${performanceDate}T12:00:00`).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  useEffect(() => {
    if (currentRole !== 'CRE' || !currentUser?.id) return undefined;

    let active = true;
    const refreshServicePermissions = async () => {
      try {
        const response = await api.get('/auth/me');
        if (!active || response.data.user?.id !== currentUser.id) return;
        setCurrentUser((user) => user?.id === currentUser.id
          ? {
            ...user,
            freeServiceEnabled: response.data.user.freeServiceEnabled === true,
            warrantyEnabled: response.data.user.warrantyEnabled === true,
          }
          : user);
        const freeServiceEnabled = response.data.user.freeServiceEnabled === true;
        const warrantyEnabled = response.data.user.warrantyEnabled === true;
        if ((activeView === 'Free Service' && !freeServiceEnabled)
          || (activeView === 'Follow-up Free Service' && !freeServiceEnabled)
          || (activeView === 'Warranty' && !warrantyEnabled)
          || (activeView === 'Follow-up Warranty' && !warrantyEnabled)) {
          navigate(routeByView.Dashboard, { replace: true });
          setDueRecords([]);
          setFollowUps([]);
        }
      } catch (error) {
        if (error.response?.status !== 401) console.error('Failed to refresh CRE permissions.', error);
      }
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refreshServicePermissions();
    };
    const intervalId = window.setInterval(refreshServicePermissions, 30000);
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);

    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [currentRole, currentUser?.id, activeView, navigate]);

  useEffect(() => {
    userSavingRef.current = userSaving;
  }, [userSaving]);

  useEffect(() => () => {
    if (userFormCloseTimerRef.current) window.clearTimeout(userFormCloseTimerRef.current);
  }, []);

  useEffect(() => {
    if (!userFormOpen) return undefined;

    previousUserFormFocusRef.current = document.activeElement;
    const previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    userFormCloseButtonRef.current?.focus();

    function handleDialogKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!userSavingRef.current) closeUserForm();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = [...(userFormDialogRef.current?.querySelectorAll(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
      ) || [])].filter((element) => element.getAttribute('aria-hidden') !== 'true');
      if (!focusable.length) {
        event.preventDefault();
        userFormDialogRef.current?.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', handleDialogKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDialogKeyDown);
      document.body.style.overflow = previousBodyOverflow;
      previousUserFormFocusRef.current?.focus?.();
    };
  }, [userFormOpen]);

  useEffect(() => {
    if (!importRollbackBatch) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !importRollbackSaving) setImportRollbackBatch(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [importRollbackBatch, importRollbackSaving]);

  const visibleDueViews = Object.fromEntries(Object.entries(dueViews).filter(([view]) => (
    (view !== 'Free Service' || canAccessFreeService) && (view !== 'Warranty' || canAccessWarranty)
  )));
  const visibleFollowUpViews = Object.fromEntries(Object.entries(followUpViews).filter(([view]) => (
    (view !== 'Follow-up Free Service' || canAccessFreeService) && (view !== 'Follow-up Warranty' || canAccessWarranty)
  )));
  useEffect(() => {
    if (activeView !== 'Master list' || !['ADMIN', 'GM', 'CCM', 'CRE'].includes(currentRole)) return undefined;
    const filters = {
      search: masterListSearch,
      creId: masterListCreFilter,
      dueCategory: masterListDueFilter,
      repairType: masterListRepairFilter,
      contactStatus: masterListContactFilter,
      ...masterDateFilters,
      ccmId: ['ADMIN', 'GM'].includes(currentRole) ? masterListTeam : '',
    };
    if (JSON.stringify(filters) === masterListAppliedFiltersRef.current) return undefined;
    const timeout = window.setTimeout(() => {
      refreshMasterList(filters);
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [activeView, currentRole, masterListSearch, masterListCreFilter, masterListDueFilter, masterListRepairFilter, masterListContactFilter, masterListTeam, masterDateFilters, refreshMasterList]);
  useEffect(() => {
    if (!(activeView in dueViews)) return undefined;
    const signature = JSON.stringify({
      viewName: activeView,
      search: dueSearch,
      dueCategory: accordionDueCategoryFilter,
      repairType: accordionRepairTypeFilter,
      serviceListFilters,
    });
    if (signature === dueAppliedFilters[activeView]) return undefined;
    const timeout = window.setTimeout(() => {
      setDueAppliedFilters((current) => ({ ...current, [activeView]: signature }));
      loadDueData(activeView, {
        search: dueSearch,
        dueCategory: accordionDueCategoryFilter,
        repairType: accordionRepairTypeFilter,
      });
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [activeView, dueSearch, accordionDueCategoryFilter, accordionRepairTypeFilter, serviceListFilters, loadDueData, dueAppliedFilters]);
  useEffect(() => {
    if (activeView in followUpViews) setFollowUpDateFilters(todayDateFilters());
  }, [activeView]);
  useEffect(() => {
    if (!(activeView in followUpViews)) return undefined;
    const signature = JSON.stringify({ viewName: activeView, search: followUpSearch, serviceListFilters, followUpDateFilters });
    const source = followUpViews[activeView].source;
    if (signature === followUpAppliedFilters[source]) return undefined;
    const timeout = window.setTimeout(() => {
      setFollowUpAppliedFilters((current) => ({ ...current, [source]: signature }));
      loadFollowUps(source, { search: followUpSearch });
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [activeView, followUpSearch, serviceListFilters, followUpDateFilters, loadFollowUps, followUpAppliedFilters]);
  const masterRecords = calls;
  const wpCres = masterListCres.filter((cre) => {
    if (wpCcmId) return cre.ccmId === wpCcmId;
    if (wpWorkshopId) return cre.workshopId === wpWorkshopId;
    return true;
  });
  const wpMaxDaily = Math.max(1, ...(wpData?.daily || []).map((entry) => Math.max(entry.calls, entry.appointments)));
  const wpMaxOutcome = Math.max(1, ...(wpData?.outcomes || []).map((entry) => entry.count));
  const wpMaxBreakdown = Math.max(1, ...(wpData?.breakdown || []).map((entry) => entry.calls));
  const wpNow = new Date();
  // Data starts in 2015, so offer every year from now back to 2015.
  const wpYears = Array.from({ length: Math.max(1, wpNow.getFullYear() - 2015 + 1) }, (_, index) => wpNow.getFullYear() - index);
  const visibleNavItems = [
    ...(currentRole === 'FREE_SERVICE_CRE'
      ? ['Dashboard', 'Import', 'Customer', 'Follow-up', 'Appointments', 'Performance']
      : currentRole === 'CRE'
      ? ['Dashboard', 'Master list', ...navItems.filter((item) => !['Dashboard', 'Allocations', 'Imports', 'Reports'].includes(item)), 'Performance']
      : currentRole === 'CCM'
        ? ['Dashboard', 'Master list', ...navItems.filter((item) => !['Dashboard'].includes(item)), 'Performance', 'Workshop Performance']
        : ['ADMIN', 'GM'].includes(currentRole)
          ? [...(currentRole === 'GM' ? ['Master list'] : []), ...navItems.filter((item) => !['Customers', 'Follow-ups', 'Appointments', ...(currentRole === 'GM' ? ['Allocations'] : [])].includes(item)).flatMap((item) => item === 'Reports' ? [item, 'Workshop Performance'] : [item])]
          : navItems.filter((item) => item !== 'Reports')),
    ...(currentRole === 'ADMIN' ? ['User Management', 'Operations'] : []),
    ...(currentRole === 'GM' ? ['Teams'] : []),
    ...(['CRE', 'CCM', 'GM'].includes(currentRole) ? ['Deactivation'] : []),
  ];
  const panelCustomer = customerProfile?.id === customerPanel.customerId
    ? customerProfile
    : customers.find((customer) => customer.id === customerPanel.customerId);
  const isTeamRole = currentRole === 'CRE' || currentRole === 'CCM';
  const isFreeServiceRole = currentRole === 'FREE_SERVICE_CRE';

  function renderCustomerActionPanel() {
    if (!panelCustomer) return null;
    return (
      <Suspense fallback={<SectionSkeleton />}>
        <CustomerActionPanel
          activeView={activeView}
          callError={callError}
          callForm={callForm}
          callLogs={callLogs}
          callLogsLoading={callLogsLoading}
          callMessage={callMessage}
          callSaving={callSaving}
          currentRole={currentRole}
          currentUser={currentUser}
          customerCallModalRef={customerCallModalRef}
          customerPanel={customerPanel}
          customerProfileVehicleId={customerProfileVehicleId}
          getMasterDetailLabel={getMasterDetailLabel}
          navigate={navigate}
          openCustomerProfile={openCustomerProfile}
          panelCustomer={panelCustomer}
          setCallForm={setCallForm}
          setCustomerPanel={setCustomerPanel}
          startCall={startCall}
          submitCall={submitCall}
        />
      </Suspense>
    );
  }

  function renderCustomerProfilePage() {
    if (!customerProfile) return null;
    return (
      <Suspense fallback={<SectionSkeleton />}>
        <CustomerProfilePage
          key={customerProfile.id}
          callLogs={callLogs}
          callLogsLoading={callLogsLoading}
          callNotice={profileCallNotice?.customerId === customerProfile.id ? profileCallNotice.message : ''}
          currentRole={currentRole}
          currentUser={currentUser}
          customerPanel={customerPanel}
          customerProfile={customerProfile}
          customerProfileTab={customerProfileTab}
          customerProfileVehicleId={customerProfileVehicleId}
          expandedServiceVisit={expandedServiceVisit}
          getMasterDetailLabel={getMasterDetailLabel}
          openCustomerProfile={openCustomerProfile}
          renderCustomerActionPanel={renderCustomerActionPanel}
          saveCustomerProfile={saveCustomerProfile}
          customerProfileSaving={customerProfileSaving}
          setCustomerProfileTab={setCustomerProfileTab}
          setExpandedServiceVisit={setExpandedServiceVisit}
          startCall={startCall}
        />
      </Suspense>
    );
  }

  // Sidebar entries that expand into sub-pages; the parent only toggles, the children navigate.
  const navAccordions = {
    ...(isFreeServiceRole ? {
      Customer: {
        open: customersMenuOpen,
        toggle: () => setCustomersMenuOpen((open) => !open),
        items: [{
          view: 'Free-Service Customer',
          label: 'Free Service',
          icon: Gift,
          open: () => setFreeServiceCustomerMenuOpen((open) => !open),
          expanded: freeServiceCustomerMenuOpen,
          children: ['2 Months', '1 Year', '2 Years'].map((label) => ({
            view: `Free-Service Customer · ${label}`,
            label,
            open: () => setActiveView(`Free-Service Customer · ${label}`),
          })),
        }],
      },
      'Follow-up': {
        open: followUpMenuOpen,
        toggle: () => setFollowUpMenuOpen((open) => !open),
        items: [{
          view: 'Free-Service Follow-up',
          label: 'Free Service',
          icon: Gift,
          open: () => setFreeServiceFollowUpMenuOpen((open) => !open),
          expanded: freeServiceFollowUpMenuOpen,
          children: ['2 Months', '1 Year', '2 Years'].map((label) => ({
            view: `Free-Service Follow-up · ${label}`,
            label,
            open: () => setActiveView(`Free-Service Follow-up · ${label}`),
          })),
        }],
      },
    } : {}),
    ...(isTeamRole ? {
      Customers: {
        open: customersMenuOpen,
        toggle: () => setCustomersMenuOpen((open) => !open),
        items: Object.entries(visibleDueViews).map(([view, config]) => ({ view, label: config.label, icon: config.icon, open: () => openDueList(view) })),
      },
      'Follow-ups': {
        open: followUpMenuOpen,
        toggle: () => setFollowUpMenuOpen((open) => !open),
        items: Object.entries(visibleFollowUpViews).map(([view, config]) => ({ view, label: config.label, icon: config.icon, open: () => openFollowUpList(view) })),
      },
    } : {}),
    ...(currentRole === 'CCM' ? {
      Performance: {
        open: performanceMenuOpen,
        toggle: () => setPerformanceMenuOpen((open) => !open),
        items: [
          { view: 'Performance', label: 'Individual Performance', icon: Activity, open: openPerformance },
          { view: 'Performance Board', label: 'Performance Board', icon: BarChart3, open: openPerformanceBoard },
        ],
      },
    } : {}),
  };
  const dueSearchTerm = dueSearch.trim().toLowerCase();
  const activeDueKind = dueViews[activeView]?.kind;
  const visibleDueRecords = dueRecords.filter((record) => matchesAccordionFilters(
    record,
    dueSearchTerm,
    activeDueKind === 'due' ? 'due' : activeDueKind,
  ));
  const allocationSearchTerm = allocationSearch.trim().toLowerCase();
  const allocationRecords = currentRole === 'CCM'
    ? masterRecords.filter((record) => Boolean(record.assigneeId) || record.allocationQueue)
    : masterRecords;
  const visibleAllocationRecords = allocationSearchTerm
    ? allocationRecords.filter((record) => [record.type, record.dueDate, record.name, record.mobile, record.model, record.vin, record.registrationNumber, record.status, record.assigneeName]
      .some((value) => String(value || '').toLowerCase().includes(allocationSearchTerm)))
    : allocationRecords;
  const activeFollowUpSource = followUpViews[activeView]?.source;
  const followUpServiceKind = activeFollowUpSource === 'FREE_SERVICE' ? 'free' : activeFollowUpSource === 'WARRANTY' ? 'warranty' : null;
  const followUpTableRecords = followUpServiceKind ? followUps.map((followUp) => {
    const saleDate = followUp.vehicle?.saleDate;
    const fallbackExpiry = saleDate ? new Date(saleDate) : null;
    if (fallbackExpiry && !Number.isNaN(fallbackExpiry.getTime())) {
      const targetMonth = new Date(fallbackExpiry.getFullYear() + 3, fallbackExpiry.getMonth(), 1);
      const lastDay = new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate();
      fallbackExpiry.setFullYear(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(fallbackExpiry.getDate(), lastDay));
    }
    const expiryValue = followUp.warrantyExpiryDate
      || (fallbackExpiry && !Number.isNaN(fallbackExpiry.getTime()) ? fallbackExpiry : null);
    const expiry = expiryValue ? new Date(expiryValue) : null;
    const fallbackWindowStart = expiry ? new Date(expiry.getFullYear(), expiry.getMonth() - 1, 1) : null;
    const fallbackWindowEnd = expiry ? new Date(expiry.getFullYear(), expiry.getMonth(), 0) : null;
    return {
      id: followUp.id,
      followUpId: followUp.id,
      customerId: followUp.customer.id,
      vehicleId: followUp.vehicleId,
      milestoneId: followUp.milestoneId,
      name: followUp.customer.fullName,
      mobile: followUp.customer.mobileNumber,
      model: followUp.vehicle?.model,
      registrationNumber: followUp.vehicle?.registrationNumber,
      vin: followUp.vehicle?.vin,
      saleDate,
      milestoneName: followUp.milestone?.milestone ? `${['', 'First', 'Second', 'Third'][followUp.milestone.milestone]} free service` : 'Free service',
      dueDate: followUp.milestone?.dueDate,
      expiryDate: followUp.expiryDate,
      graceStatus: followUp.graceStatus,
      callingStartDate: followUp.callingStartDate,
      warrantyExpiryDate: expiry,
      callingWindow: fallbackWindowStart ? { start: fallbackWindowStart, end: fallbackWindowEnd } : null,
      contactStatus: followUp.contactStatus || 'Not contacted',
      callStatus: followUp.callStatus || 'Not contacted',
      lastCall: followUp.lastCall,
      assigneeName: followUp.cre?.name || null,
      assigneeId: followUp.cre?.id || null,
      followUpStatus: followUp.status,
      followUp: { id: followUp.id, followUpAt: followUp.followUpAt, status: followUp.status },
      callSource: followUp.source,
    };
  }) : [];
  const visibleFollowUpTableRecords = followUpTableRecords;
  const visibleFollowUps = followUps;
  const dayAppointments = appointments.filter((appointment) => localDateKey(appointment.scheduledAt) === selectedDay);
  const userTree = buildUserTree(managedUsers);

  function matchesAccordionFilters(record, search, kind) {
    if (kind === 'due' && accordionDueCategoryFilter) {
      const dueCategory = record.dueCategory;
      if (accordionDueCategoryFilter === 'allDue') {
        if (!['6m', '1y'].includes(dueCategory)) return false;
      } else if (dueCategory !== accordionDueCategoryFilter) return false;
    }
    if (kind === 'due' && accordionRepairTypeFilter && record.type !== accordionRepairTypeFilter) return false;
    if (kind === 'due' && serviceListFilters.pastDueOnly === 'true') {
      if (!isPastDueDate(record.dueDate)) return false;
    }
    if (!search) return true;

    const searchValues = [
      record.name,
      record.customerName,
      record.mobile,
      record.mobileNumber,
      record.vin,
      record.model,
      record.registrationNumber,
      record.milestoneName,
      record.assigneeName,
      record.repairOrderNo,
      record.roNumber,
      ...(record.workshopVisits || []).flatMap((visit) => [
        visit.repairOrderNo,
        visit.importedDetails?.roNumber,
      ]),
    ];
    return searchValues.some((value) => String(value || '').toLowerCase().includes(search));
  }

  function serviceListDefaultFilters(kind) {
    return kind === 'free' || kind === 'followup-free' ? { graceStatus: 'active' } : {};
  }

  function renderAccordionFilters(search, setSearch, ariaLabel, kind) {
    const defaultFilters = serviceListDefaultFilters(kind);
    return (
      <AccordionFilters
        search={search}
        onSearchChange={setSearch}
        ariaLabel={ariaLabel}
        kind={kind}
        dueCategory={accordionDueCategoryFilter}
        onDueCategoryChange={setAccordionDueCategoryFilter}
        repairType={accordionRepairTypeFilter}
        onRepairTypeChange={setAccordionRepairTypeFilter}
        filters={serviceListFilters}
        defaultFilters={defaultFilters}
        onFilterChange={(key, value) => setServiceListFilters((current) => ({ ...current, [key]: value }))}
        onClear={() => {
          setServiceListFilters(defaultFilters);
          if (activeView in followUpViews) changeFollowUpDateFilter(null, '');
        }}
        dateFilters={activeView in followUpViews ? followUpDateFilters : null}
        onDateFilterChange={changeFollowUpDateFilter}
        currentRole={currentRole}
        allocationCres={allocationCres}
      />
    );
  }

  function renderServiceListTable(kind, records = visibleDueRecords, followUpQueue = false, emptyMessage) {
    return (
      <ServiceListTable
        kind={kind}
        records={records}
        followUpQueue={followUpQueue}
        workshopTimeZone={workshopTimeZone}
        emptyMessage={emptyMessage}
        loading={dueLoading}
        currentRole={currentRole}
        onOpenCustomer={stableOpenDueCustomer}
        onChangeFollowUpStatus={stableChangeFollowUpStatus}
      />
    );
  }

  function renderMasterCallTable(records, loading, { assignable = false, dueMode = false, emptyMessage } = {}) {
    return (
      <MasterCallTable
        records={records}
        loading={loading}
        assignable={assignable}
        dueMode={dueMode}
        emptyMessage={emptyMessage}
        currentRole={currentRole}
        currentUserId={currentUser?.id}
        activeView={activeView}
        dateDisplayTimeZone={activeView === 'Master list' ? workshopTimeZone : undefined}
        allocationCres={allocationCres}
        savingId={masterListSavingId}
        onOpenProfile={dueMode ? stableOpenDueProfile : stableOpenListProfile}
        onStartCall={dueMode ? stableOpenDueCall : stableStartCallFromMasterRecord}
        onChangeAssignee={stableChangeMasterListAssignee}
      />
    );
  }

  useEffect(() => {
    routeActionsRef.current = {
      Dashboard: openDashboard,
      Customers: openCustomers,
      Appointments: openAppointments,
      Allocations: openAllocations,
      Imports: openImports,
      Reports: openReports,
      'Master list': () => {
        if (calls.length === 0 && masterListPageInfo.total === 0) openMasterList();
      },
      Performance: openPerformance,
      'Performance Board': openPerformanceBoard,
      'User Management': openUserManagement,
      'Due 1-Year': () => { if (dueRecordsView !== 'Due 1-Year' || !dueRecords.length) openDueList('Due 1-Year'); },
      'Due 6-Month': () => { if (dueRecordsView !== 'Due 6-Month' || !dueRecords.length) openDueList('Due 6-Month'); },
      'Free Service': () => { if (dueRecordsView !== 'Free Service' || !dueRecords.length) openDueList('Free Service'); },
      Warranty: () => { if (dueRecordsView !== 'Warranty' || !dueRecords.length) openDueList('Warranty'); },
      'Follow-up Service': () => { if (followUpsSource !== 'SERVICE' || !followUps.length) openFollowUpList('Follow-up Service'); },
      'Follow-up Free Service': () => { if (followUpsSource !== 'FREE_SERVICE' || !followUps.length) openFollowUpList('Follow-up Free Service'); },
      'Follow-up Warranty': () => { if (followUpsSource !== 'WARRANTY' || !followUps.length) openFollowUpList('Follow-up Warranty'); },
      CcmProfile: (ccmId) => {
        if (currentRole === 'CCM') {
          openOwnMonthlyData();
        } else if (ccmId) {
          const ccm = managedTeams.ccms.find((team) => team.ccmId === ccmId);
          openCcmProfile(ccm || { ccmId, name: `CCM ${ccmId}` });
        }
      },
      CustomerProfile: (_ccmId, customerId) => {
        setCustomerProfileVehicleId('');
        loadCustomerProfile(customerId);
      },
    };
  });

  useEffect(() => {
    if (!authChecked) return;
    if (!currentUser) {
      if (location.pathname !== '/login') navigate('/login', { replace: true });
      return;
    }

    const route = resolveRoute(location.pathname);
    const normalizedPath = location.pathname.replace(/\/+$/, '') || '/';
    const canonicalPath = customerListRouteAliases[normalizedPath]
      ? location.pathname
      : route.view === 'CustomerProfile' && route.customerId
        ? `/customers/${encodeURIComponent(route.customerId)}`
        : pathForView(route.view, route.ccmId);
    if (location.pathname === '/' || location.pathname === '/login' || canonicalPath !== location.pathname) {
      navigate(route.view === 'CcmProfile' && !route.ccmId ? '/dashboard' : canonicalPath, { replace: true });
      return;
    }
    if (!canAccessRoute(route.view, currentRole, currentUser, route.ccmId)) {
      navigate(routeByView.Dashboard, { replace: true });
      return;
    }
    const routeKey = `${location.key}:${route.view}`;
    if (navigationType === 'POP'
      && (route.view !== 'Dashboard' || location.key !== 'default')
      && lastLoadedRouteKeyRef.current !== routeKey) {
      lastLoadedRouteKeyRef.current = routeKey;
      routeActionsRef.current[route.view]?.(route.ccmId, route.customerId);
    }
  }, [
    authChecked,
    currentRole,
    currentUser,
    location.key,
    location.pathname,
    navigate,
    navigationType,
  ]);

  useEffect(() => {
    customerNavigationRouteRef.current = location.key;
    if (!CUSTOMER_NAVIGATION_ENABLED || activeView !== 'CustomerProfile'
      || !currentUserId || !location.state?.listOrigin
      || !activeRoute.customerId) {
      return undefined;
    }
    const controller = new AbortController();
    const routeKey = location.key;
    const token = location.state.navigationToken;
    const pending = pendingNavigationRef.current;
    if (navigationType === 'PUSH' && pending && pending.token === token && pending.data.customer.id === activeRoute.customerId) {
      pendingNavigationRef.current = null;
      setCustomerNavigation({
        routeKey, token, position: pending.data.position, version: pending.data.version,
        hasPrevious: pending.data.hasPrevious, hasNext: pending.data.hasNext,
        loading: false, error: '',
      });
      return () => controller.abort();
    }
    async function prepareNavigation() {
      setCustomerNavigation({ routeKey, loading: true, error: '' });
      try {
        const { data } = token
          ? await api.post('/customer-navigation/validate', {
            token,
            customerId: activeRoute.customerId,
            ...(Number.isSafeInteger(location.state.navigationPosition)
              ? { position: location.state.navigationPosition }
              : {}),
          }, { signal: controller.signal, timeout: CUSTOMER_NAVIGATION_TIMEOUT_MS })
          : await api.post('/customer-navigation', {
            origin: location.state.listOrigin, customerId: activeRoute.customerId,
          }, { signal: controller.signal, timeout: CUSTOMER_NAVIGATION_TIMEOUT_MS });
        if (controller.signal.aborted) return;
        if (typeof data.hasPrevious !== 'boolean' || typeof data.hasNext !== 'boolean'
          || !Number.isSafeInteger(data.position) || typeof data.version !== 'string'
          || (token ? data.customer?.id !== activeRoute.customerId : typeof data.token !== 'string')) {
          throw new Error('Invalid navigation response.');
        }
        if (!token) {
          navigate(location.pathname, {
            replace: true,
            state: {
              ...location.state,
              navigationToken: data.token,
              navigationPosition: data.position,
            },
          });
          return;
        }
        showNavigationProfile(data.customer);
        setCustomerNavigation({
          routeKey, token, position: data.position, version: data.version,
          hasPrevious: data.hasPrevious, hasNext: data.hasNext, loading: false, error: '',
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          if (token || [401, 403, 404, 409, 410].includes(error.response?.status)) {
            clearNavigationProfile();
          }
          setCustomerNavigation({
            routeKey, loading: false,
            error: error.response?.data?.message || 'Customer navigation is unavailable.',
          });
        }
      }
    }
    prepareNavigation();
    return () => controller.abort();
  }, [activeView, activeRoute.customerId, authChecked, currentUserId, location.key, location.pathname, location.state, navigate, navigationType]);

  useEffect(() => {
    if (customerPanel.mode !== 'call') return undefined;
    customerCallModalRef.current?.focus();
    function handleCallModalKeyDown(event) {
      if (event.key === 'Escape' && !callSaving) {
        setCustomerPanel({ customerId: null, mode: 'options' });
      }
    }
    document.addEventListener('keydown', handleCallModalKeyDown);
    return () => document.removeEventListener('keydown', handleCallModalKeyDown);
  }, [activeView, callSaving, customerPanel.mode]);

  const stableOpenDueCustomer = useStableCallback((record, mode, fromList = false) => openDueCustomer(
    record, mode, fromList && activeView === 'Free Service' ? 'FREE_SERVICE' : '',
  ));
  const stableOpenDueProfile = useStableCallback((record) => openDueCustomer(record, 'profile'));
  const stableOpenDueCall = useStableCallback((record) => openDueCustomer(
    record, 'call', activeView === 'Due 6-Month' ? 'SIX_MONTH' : activeView === 'Due 1-Year' ? 'ONE_YEAR' : '',
  ));
  const stableChangeFollowUpStatus = useStableCallback(changeFollowUpStatus);
  const stableOpenListProfile = useStableCallback((record) => openCustomerProfile(record, record));
  const stableStartCallFromMasterRecord = useStableCallback(startCallFromMasterRecord);
  const stableChangeMasterListAssignee = useStableCallback(changeMasterListAssignee);

  function retryInitialLoad() {
    setInitialDataError('');
    setInitialDataLoading(true);
    initialLoadPromiseRef.current = null;
    setAuthChecked(false);
    setSessionVersion((version) => version + 1);
  }

  if (!authChecked) {
    return (
      <main className="auth-loading" aria-live="polite">
        <div className="initial-progress" aria-hidden="true"><span /></div>
        <div className="initial-load-card">
          <div className="initial-load-message">
            <h1>Workspace is loading</h1>
            <p>please wait</p>
          </div>
          <button type="button" className="primary-btn" onClick={retryInitialLoad}>Retry</button>
        </div>
      </main>
    );
  }

  if (initialDataError) {
    return (
      <main className="auth-loading initial-load-error" role="alert">
        <h1>Workspace could not be loaded</h1>
        <p>{initialDataError}</p>
        <button type="button" className="primary-btn" onClick={retryInitialLoad}>Retry</button>
      </main>
    );
  }

  if (!currentUser) {
    return (
      <main className="auth-page">
        <div className="auth-shell">
          <section className="auth-brand-panel">
            <div className="auth-brand-lockup">
              <img className="brand-mark" src="/avenor-mark.svg" width="58" height="58" alt="AVENOR logo mark" />
              <div>
                <p className="eyebrow">WORKSHOP CRM</p>
                <p className="auth-brand-name">AVENOR</p>
              </div>
            </div>
            <h1><span>Know who to call.</span><br />{' '}And when.</h1>
          </section>
          <form className="auth-form" onSubmit={submitLogin}>
            <p className="eyebrow">Team access</p>
            <h2>Sign in</h2>
            <p className="auth-intro">Enter your credentials to access your service workspace.</p>
            {loginError && <p className="form-alert error" role="alert">{loginError}</p>}
            <label>Username<input required autoComplete="username" value={loginForm.username} onChange={(event) => setLoginForm({ ...loginForm, username: event.target.value.toLowerCase() })} /></label>
            <label>Password<input required type="password" autoComplete="current-password" value={loginForm.password} onChange={(event) => setLoginForm({ ...loginForm, password: event.target.value })} /></label>
            <button type="submit" className="primary-btn" disabled={loginBusy}>{loginBusy ? 'Signing in…' : 'Sign in'}</button>
          </form>
        </div>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-block">
          <img className="brand-mark" src="/avenor-mark.svg" width="46" height="46" alt="AVENOR logo mark" />
          <div>
            <p className="eyebrow">WORKSHOP CRM</p>
            <h1>AVENOR</h1>
          </div>
        </div>

        <nav className="nav-list" aria-label="Sidebar navigation">
          {visibleNavItems.map((item) => {
            const NavIcon = navIcons[item] || LayoutDashboard;
            const accordion = navAccordions[item];
            const accordionHasActiveRoute = Boolean(accordion) && accordion.items.some((child) =>
              child.view === activeView || child.children?.some((nested) => nested.view === activeView),
            );
            const customerProfileActive = item === 'Customers' && activeView === 'CustomerProfile';
            const accordionOpen = Boolean(accordion) && (accordion.open || accordionHasActiveRoute || customerProfileActive);
            const navItemActive = item === activeView || accordionHasActiveRoute || customerProfileActive;
            return (
              <Fragment key={item}>
              <button
                type="button"
                title={item === 'Deactivation' && currentRole === 'CCM' && deactivationUnread ? 'Deactivation — unread tickets' : item}
                aria-current={item === activeView && !accordion || customerProfileActive ? 'page' : undefined}
                aria-expanded={accordion ? accordionOpen : undefined}
                onClick={() => {
                  if (item === 'Deactivation' && activeView === 'Deactivation') markDeactivationRead();
                  return accordion ? accordion.toggle() : item === 'Dashboard' ? openDashboard() : item === 'Import' ? setActiveView('Free-Service Import') : item === 'Master list' ? openMasterList() : item === 'Customers' ? openCustomers() : item === 'Appointments' ? openAppointments() : item === 'Allocations' ? openAllocations() : item === 'Imports' ? openImports() : item === 'User Management' ? openUserManagement() : item === 'Monthly Data' ? openOwnMonthlyData() : item === 'Performance' ? openPerformance() : item === 'Reports' ? openReports() : setActiveView(item);
                }}
                className={`nav-item${navItemActive ? ' active' : ''}${item === 'Deactivation' ? ' deactivation-nav-item' : ''}`}
              >
                <NavIcon size={18} strokeWidth={1.8} aria-hidden="true" />
                <span>{item}</span>
                {item === 'Deactivation' && currentRole === 'CCM' && deactivationUnread && <span className="deactivation-unread" aria-label="Unread deactivation tickets">Unread</span>}
                {accordion && <ChevronDown className={accordionOpen ? 'nav-chevron open' : 'nav-chevron'} size={15} aria-hidden="true" />}
              </button>
              {item === 'Deactivation' && currentRole === 'CCM' && deactivationNoticeError && <p className="form-alert error" role="alert">{deactivationNoticeError}</p>}
              {accordionOpen && accordion.items.map((child) => {
                const SubIcon = child.icon;
                const childHasActiveRoute = child.children?.some((nested) => nested.view === activeView) || false;
                const childIsActive = child.view === activeView || childHasActiveRoute;
                const childExpanded = Boolean(child.children) && (child.expanded || childHasActiveRoute);
                return (
                  <Fragment key={child.view}>
                    <button
                      type="button"
                      title={child.label}
                      aria-current={child.view === activeView && !child.children ? 'page' : undefined}
                      aria-expanded={child.children ? childExpanded : undefined}
                      onClick={child.open}
                      className={childIsActive ? 'nav-item nav-subitem active' : 'nav-item nav-subitem'}
                    >
                      <SubIcon size={16} strokeWidth={1.8} aria-hidden="true" />
                      <span>{child.label}</span>
                      {child.children && <ChevronDown className={childExpanded ? 'nav-chevron open' : 'nav-chevron'} size={15} aria-hidden="true" />}
                    </button>
                    {childExpanded && child.children?.map((nested) => (
                      <button
                        key={nested.view}
                        type="button"
                        title={nested.label}
                        aria-current={nested.view === activeView ? 'page' : undefined}
                        onClick={nested.open}
                        className={nested.view === activeView ? 'nav-item nav-subitem nav-subitem-nested active' : 'nav-item nav-subitem nav-subitem-nested'}
                      >
                        <span>{nested.label}</span>
                      </button>
                    ))}
                  </Fragment>
                );
              })}
              </Fragment>
            );
          })}
          <button type="button" className="nav-item nav-signout" onClick={signOut} aria-label="Sign out" title="Sign out">
            <LogOut size={18} strokeWidth={1.8} aria-hidden="true" />
            <span>Sign out</span>
          </button>
        </nav>

        <div className="sidebar-card">
          <p className="eyebrow">Signed in</p>
          <strong>{currentUser.name}</strong>
          <span>{currentRole === 'FREE_SERVICE_CRE' ? 'Free-Service CRE' : currentUser.role} · {currentUser.username}</span>
          {['ADMIN', 'CCM', 'CRE'].includes(currentRole) && currentUser.dealerCode && (
            <span>Dealer code · {currentUser.dealerCode}</span>
          )}
          <button type="button" className="outline-btn" onClick={signOut}>Sign out</button>
        </div>
      </aside>

      <main className="main-panel">
        <header className={activeView === 'CustomerProfile' ? 'topbar customer-profile-topbar' : 'topbar'}>
          <div>
            <p className="eyebrow">{activeView === 'Deactivation' ? 'Vehicle lifecycle' : activeView === 'Free-Service Import' ? 'Free Service' : activeView.startsWith('Free-Service Customer') ? 'Free-Service customers' : activeView.startsWith('Free-Service Follow-up') ? 'Free-Service follow-up' : activeView in dueViews ? 'Service follow-up' : activeView in followUpViews ? 'Next actions' : activeView === 'Performance Board' ? 'Team activity' : activeView === 'User Management' ? 'Administration' : activeView === 'Teams' ? 'Team management' : activeView === 'Operations' ? 'Platform health' : activeView === 'CcmProfile' ? 'CCM profile' : activeView === 'CustomerProfile' ? 'Customer record' : activeView === 'Master list' ? 'Customer follow-up' : activeView === 'Customers' ? 'Customer records' : activeView === 'Follow-ups' ? 'Next actions' : activeView === 'Appointments' ? 'Workshop schedule' : activeView === 'Allocations' ? 'CRE workload' : activeView === 'Imports' ? 'Data management' : activeView === 'Performance' ? 'Your activity' : activeView === 'Reports' ? 'CRM activity' : activeView === 'Workshop Performance' ? 'Service analytics' : 'Overview'}</p>
            <h2>{activeView === 'Deactivation' ? 'Deactivation' : activeView === 'Free-Service Import' ? 'Import' : activeView.startsWith('Free-Service Customer') ? activeView.replace('Free-Service Customer · ', '') : activeView.startsWith('Free-Service Follow-up') ? `Follow-up · ${activeView.replace('Free-Service Follow-up · ', '')}` : activeView in dueViews ? dueViews[activeView].label : activeView in followUpViews ? `Follow-ups · ${followUpViews[activeView].label}` : activeView === 'Performance Board' ? 'Performance Board' : activeView === 'User Management' ? 'User Management' : activeView === 'Teams' ? 'Teams' : activeView === 'Operations' ? 'Internal Operations' : activeView === 'CcmProfile' ? selectedCcm?.name || 'Monthly Customer Data' : activeView === 'CustomerProfile' ? customerProfile?.name || customerProfile?.fullName || 'Customer profile' : activeView === 'Master list' ? 'Master call list' : activeView === 'Customers' ? 'Customers and vehicles' : activeView === 'Follow-ups' ? 'Follow-up queue' : activeView === 'Appointments' ? 'Appointments' : activeView === 'Allocations' ? 'Vehicle allocations' : activeView === 'Imports' ? 'Data Imports' : activeView === 'Performance' ? 'Performance' : activeView === 'Reports' ? 'Reports' : activeView === 'Workshop Performance' ? 'Workshop Performance' : 'Service operations dashboard'}</h2>
          </div>
          {activeView === 'User Management' ? (
            <div id="user-mgmt-topbar-actions" className="inline-actions" />
          ) : activeView === 'Teams' ? (
            <div id="gm-teams-topbar-actions" className="inline-actions" />
          ) : activeView === 'Imports' ? (
            <div id="imports-topbar-actions" className="inline-actions" />
          ) : activeView === 'CcmProfile' ? (
            <button type="button" className="outline-btn" onClick={() => setActiveView(currentRole === 'ADMIN' ? 'User Management' : 'Dashboard')}><ArrowLeft size={16} aria-hidden="true" />{currentRole === 'ADMIN' ? 'Users' : 'Dashboard'}</button>
          ) : activeView === 'CustomerProfile' ? (
            <>
              <div className="customer-profile-navigation-slot">
                {customerNavigation?.routeKey === location.key && customerNavigation.token && (
                  <nav className="customer-profile-navigation" aria-label="Customer list navigation">
                    <button type="button" className="outline-btn" disabled={customerNavigation.loading || !customerNavigation.hasPrevious}
                      onClick={() => moveCustomerNavigation('previous')}><ArrowLeft size={15} aria-hidden="true" />Previous</button>
                    <button type="button" className="outline-btn" disabled={customerNavigation.loading || !customerNavigation.hasNext}
                      onClick={() => moveCustomerNavigation('next')}>Next<ArrowRight size={15} aria-hidden="true" /></button>
                  </nav>
                )}
              </div>
              <button type="button" className="outline-btn customer-profile-back-btn" onClick={() => {
                const steps = location.state?.profileBackSteps;
                navigate(Number.isSafeInteger(steps) && steps > 0 && steps <= window.history.state?.idx ? -steps : -1);
              }}>
                <ArrowLeft size={16} aria-hidden="true" />
                <span>Back</span>
              </button>
            </>
          ) : activeView in followUpViews ? (
            <span className="live-indicator">{followUpsLoading ? 'Loading…' : `${followUps.length} pending`}</span>
          ) : activeView === 'Allocations' ? (
            ['ADMIN', 'GM'].includes(String(currentUser?.role || '').toUpperCase()) && <button type="button" className="primary-btn" onClick={() => { setAllocationFormOpen((open) => !open); setAllocationMessage(''); setAllocationError(''); }}>
              <ClipboardList size={17} aria-hidden="true" />
              {allocationFormOpen ? 'Close form' : 'Assign vehicle'}
            </button>
          ) : activeView === 'Imports' ? (
            canImport && <button type="button" className="outline-btn" onClick={downloadImportTemplate}>
              <Download size={16} aria-hidden="true" /> CSV template
            </button>
          ) : activeView === 'Appointments' ? (
            <button type="button" className="primary-btn" onClick={() => { setAppointmentFormOpen((open) => !open); setAppointmentMessage(''); setAppointmentError(''); }}>
              <CalendarPlus2 size={17} aria-hidden="true" />
              {appointmentFormOpen ? 'Close form' : 'New appointment'}
            </button>
          ) : activeView === 'Customers' ? (
            canCreateCustomer && <button type="button" className="primary-btn" onClick={() => { setCustomerFormOpen((open) => !open); setCustomerMessage(''); setCustomerError(''); }}>
              <UserRoundPlus size={17} aria-hidden="true" />
              {customerFormOpen ? 'Close form' : 'New customer'}
            </button>
          ) : activeView in dueViews ? (
            <span className="live-indicator">{dueLoading ? 'Loading…' : `${dueRecords.length} customers`}</span>
          ) : activeView === 'Dashboard' ? (
            <div className="header-actions dashboard-header-actions">
              {['GM', 'CCM', 'CRE'].includes(currentRole) && (
                <a className="outline-btn user-guide-link" href="/user-guide.pdf" target="_blank" rel="noreferrer">
                  <BookOpen size={16} aria-hidden="true" />
                  User Guide
                </a>
              )}
              <span className="header-date"><CalendarDays size={16} aria-hidden="true" />{new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}{loading ? ' · Updating…' : ''}</span>
            </div>
          ) : activeView === 'Performance Board' ? (
            <div className="header-actions performance-period-picker">
              <label className="inline-filter">Day
                <input type="date" value={boardDate} max={new Date().toLocaleDateString('en-CA')} onChange={(event) => event.target.value && loadBoard(event.target.value)} />
              </label>
              <span className="live-indicator">{boardLoading ? 'Updating…' : ''}</span>
            </div>
          ) : activeView === 'Performance' ? (
            <div className="header-actions performance-period-picker">
              {currentRole === 'CCM' && (
                <select aria-label="Select CRE" value={performanceCreId} onChange={(event) => changePerformanceCre(event.target.value)}>
                  <option value="">Select CRE</option>
                  <optgroup label="Regular CRE">
                    {allocationCres.map((cre) => <option key={cre.id} value={cre.id}>{cre.name}</option>)}
                  </optgroup>
                  <optgroup label="Free-Service CRE">
                    {freeServiceCres.map((cre) => <option key={cre.id} value={cre.id}>{cre.name} · Free-Service CRE</option>)}
                  </optgroup>
                </select>
              )}
              <label className="performance-control">
                <span>View</span>
                <select aria-label="Performance range" value={performanceRange} onChange={(event) => changePerformanceRange(event.target.value)}>
                  <option value="day">Single day</option>
                  <option value="month">Whole month</option>
                </select>
              </label>
              <label className="performance-control">
                <span>Month</span>
                <select aria-label="Month" value={performanceMonth} onChange={(event) => changePerformancePeriod(performanceYear, Number(event.target.value))}>
                  {monthOptions.map((name, index) => <option key={name} value={index + 1} disabled={performanceYear === new Date().getFullYear() && index + 1 > new Date().getMonth() + 1}>{name}</option>)}
                </select>
              </label>
              <label className="performance-control">
                <span>Year</span>
                <select aria-label="Year" value={performanceYear} onChange={(event) => changePerformancePeriod(Number(event.target.value), performanceMonth)}>
                  {Array.from({ length: 5 }, (_, index) => new Date().getFullYear() - index).map((year) => <option key={year} value={year}>{year}</option>)}
                </select>
              </label>
              {(currentRole === 'CRE' || currentRole === 'FREE_SERVICE_CRE' || (currentRole === 'CCM' && performanceCreId)) && (
                performanceRange === 'day' && <label className="performance-control performance-date-filter">
                  <span>Activity date</span>
                  <input
                    type="date"
                    aria-label="View performance for date"
                    value={performanceDate}
                    max={localDateKey(new Date())}
                    onChange={(event) => changePerformanceDate(event.target.value)}
                  />
                </label>
              )}
              {performanceLoading && <span className="live-indicator">Updating…</span>}
            </div>
          ) : activeView === 'Workshop Performance' && ['ADMIN', 'GM', 'CCM'].includes(currentRole) ? (
            <div className="header-actions">
              <button
                type="button"
                className="outline-btn export-pdf-btn"
                disabled={exportingPdf}
                onClick={exportWorkshopPerformancePdf}
              >
                <Download size={16} aria-hidden="true" />
                {exportingPdf ? 'Generating PDF…' : 'Export PDF'}
              </button>
            </div>
          ) : activeView === 'Reports' && ['ADMIN', 'GM', 'CCM'].includes(currentRole) ? (
            <div className="header-actions">
              <button
                type="button"
                className="outline-btn export-pdf-btn"
                disabled={exportingPdf}
                onClick={exportReportsPdf}
              >
                <Download size={16} aria-hidden="true" />
                {exportingPdf ? 'Generating PDF…' : 'Export PDF'}
              </button>
            </div>
          ) : activeView === 'Master list' ? (
            <button
              type="button"
              className="primary-btn"
              onClick={() => {
                setMasterEntryFormOpen((open) => !open);
                setMasterListError('');
                setMasterListMessage('');
              }}
            >
              <UserRoundPlus size={16} aria-hidden="true" />
              {masterEntryFormOpen ? 'Close form' : 'Add customer'}
            </button>
          ) : (
            <div className="header-actions">
              <span className="live-indicator">{currentUser.dealerCode || currentUser.role}</span>
            </div>
          )}
        </header>

        {activeView === 'Deactivation' && ['CRE', 'CCM', 'GM'].includes(currentRole) ? (
          <Suspense fallback={<SectionSkeleton />}><DeactivationPage
            role={currentRole} onChanged={refreshDeactivationUnread} openCustomerProfile={openCustomerProfile}
          /></Suspense>
        ) : activeView === 'Teams' ? (
          <Suspense fallback={<p className="panel service-empty">Loading…</p>}>
            <GmTeamsPanel />
          </Suspense>
        ) : activeView === 'User Management' ? (
          <Suspense fallback={<p className="panel service-empty">Loading…</p>}>
            <UserManagementPanel
              closeUserForm={closeUserForm}
              currentRole={currentRole}
              currentUser={currentUser}
              deleteManagedAccount={deleteManagedAccount}
              editingUserId={editingUserId}
              franchises={franchises}
              workshops={workshops}
              deletedOrgUsers={deletedOrgUsers}
              unresolvedOrg={unresolvedOrg}
              refreshHierarchy={openUserManagement}
              managedTeams={managedTeams}
              managedUsers={managedUsers}
              managedUsersError={managedUsersError}
              managedUsersLoading={managedUsersLoading}
              managedUsersMessage={managedUsersMessage}
              openCcmProfile={openCcmProfile}
              passwordUnlocked={passwordUnlocked}
              setPasswordUnlocked={setPasswordUnlocked}
              setUserForm={setUserForm}
              startUserEdit={startUserEdit}
              submitManagedUser={submitManagedUser}
              toggleManagedUserStatus={toggleManagedUserStatus}
              userForm={userForm}
              userFormContext={userFormContext}
              userFormCloseButtonRef={userFormCloseButtonRef}
              userFormClosing={userFormClosing}
              userFormDialogRef={userFormDialogRef}
              userFormOpen={userFormOpen}
              userSaving={userSaving}
              userTree={userTree}
            />
          </Suspense>
        ) : activeView === 'CustomerProfile' ? (
          <section className="customer-workspace">
            {customerNavigation?.routeKey === location.key && customerNavigation.error
              && <p className="form-alert error" role="alert">{customerNavigation.error}</p>}
            {customerNavigation?.routeKey === location.key && customerNavigation.loading && !customerNavigation.token
              && <p role="status">Loading customer navigation…</p>}
            {customerNavigation?.routeKey === location.key && customerNavigation.token && customerNavigation.loading
              && <p role="status">Loading customer…</p>}
            {customerProfileLoading && <p className="performance-note" role="status">Loading customer profile…</p>}
            {customerProfileError && <p className="form-alert error" role="alert">{customerProfileError}</p>}
            {!customerProfileLoading && !customerProfileError && !customerProfile && (
              <p className="empty-state">Customer profile is not available.</p>
            )}
            {!(CUSTOMER_NAVIGATION_ENABLED && location.state?.listOrigin
              && (customerNavigation?.routeKey !== location.key || customerNavigation.loading))
              && renderCustomerProfilePage()}
          </section>
        ) : activeView === 'CcmProfile' ? (
          <Suspense fallback={<p className="panel service-empty">Loading…</p>}>
            <CcmProfilePanel
              ccmProfile={ccmProfile}
              changeMonthlyPeriod={changeMonthlyPeriod}
              commitMonthlyImport={commitMonthlyImport}
              monthlyBusy={monthlyBusy}
              monthlyEntries={monthlyEntries}
              monthlyError={monthlyError}
              monthlyFile={monthlyFile}
              monthlyForm={monthlyForm}
              monthlyImports={monthlyImports}
              monthlyLoading={monthlyLoading}
              monthlyMessage={monthlyMessage}
              monthlyMonth={monthlyMonth}
              monthlyPreview={monthlyPreview}
              monthlyYear={monthlyYear}
              previewMonthlyImport={previewMonthlyImport}
              setMonthlyFile={setMonthlyFile}
              setMonthlyForm={setMonthlyForm}
              setMonthlyPreview={setMonthlyPreview}
              submitMonthlyEntry={submitMonthlyEntry}
            />
          </Suspense>
        ) : activeView === 'Performance Board' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <PerformanceBoardPanel
              board={board}
              boardError={boardError}
              boardLoading={boardLoading}
            />
          </Suspense>
        ) : activeView === 'Performance' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <PerformancePanel
              performance={performance}
              canAccessFreeService={canAccessFreeService}
              canAccessWarranty={canAccessWarranty}
              currentRole={currentRole}
              openCustomerProfile={openCustomerProfile}
              performanceCreId={performanceCreId}
              performanceDate={performanceDate}
              performanceDateLabel={performanceDateLabel}
              performanceCallsPage={performanceCallsPage}
              performanceCallsPageSize={PERFORMANCE_CALLS_PAGE_SIZE}
              onPerformanceCallsPageChange={changePerformanceCallsPage}
              performanceError={performanceError}
              performanceLoading={performanceLoading}
              performanceMonth={performanceMonth}
              performanceRange={performanceRange}
              performanceYear={performanceYear}
              viewingFreeServicePerformance={viewingFreeServicePerformance}
            />
          </Suspense>
        ) : activeView === 'Allocations' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <AllocationsPanel
              allocationCres={allocationCres}
              allocationError={allocationError}
              allocationForm={allocationForm}
              allocationFormOpen={allocationFormOpen}
              allocationMessage={allocationMessage}
              pendingRedistribution={pendingRedistribution}
              allocationSaving={allocationSaving}
              allocationSearch={allocationSearch}
              allocationTeamId={allocationTeamId}
              allocationVehicles={allocationVehicles}
              allocationsLoading={allocationsLoading}
              callError={callError}
              currentRole={currentRole}
              currentUser={currentUser}
              customerPanel={customerPanel}
              customers={allocationPicker.customers}
              customerSearch={allocationPicker.search}
              setCustomerSearch={allocationPicker.setSearch}
              customersLoading={allocationPicker.loading}
              customersError={allocationPicker.error}
              customersHasMore={allocationPicker.hasMore}
              loadMoreCustomers={allocationPicker.loadMore}
              masterListCcms={masterListCcms}
              masterListError={masterListError}
              masterListLoadingMore={masterListLoadingMore}
              masterListTeam={masterListTeam}
              renderCustomerActionPanel={renderCustomerActionPanel}
              renderMasterCallTable={renderMasterCallTable}
              setAllocationForm={setAllocationForm}
              setAllocationFormOpen={setAllocationFormOpen}
              setAllocationSearch={setAllocationSearch}
              setMasterListTeam={setMasterListTeam}
              submitAllocation={submitAllocation}
              allocatePendingCustomers={allocatePendingCustomers}
              loadMoreAllocationRecords={loadMoreAllocationRecords}
              allocationPageInfo={masterListPageInfo}
              visibleAllocationRecords={visibleAllocationRecords}
            />
          </Suspense>
        ) : activeView === 'Reports' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <ReportsPanel
              changeWorkshopFilter={changeWorkshopFilter}
              masterListCcms={masterListCcms}
              masterListFranchises={masterListFranchises}
              masterListWorkshops={masterListWorkshops}
              role={currentRole}
              wpCcmId={wpCcmId}
              wpCreId={wpCreId}
              wpCres={wpCres}
              wpData={wpData}
              wpError={wpError}
              wpFranchiseId={wpFranchiseId}
              wpLoading={wpLoading}
              wpMaxBreakdown={wpMaxBreakdown}
              wpMaxDaily={wpMaxDaily}
              wpMaxOutcome={wpMaxOutcome}
              wpMonth={wpMonth}
              wpNow={wpNow}
              wpWorkshopId={wpWorkshopId}
              wpYear={wpYear}
              wpYears={wpYears}
            />
          </Suspense>
        ) : activeView === 'Operations' && currentRole === 'ADMIN' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <OperationsDashboard />
          </Suspense>
        ) : activeView === 'Workshop Performance' ? (
          <Suspense fallback={<p className="panel service-empty">Loading Workshop Performance…</p>}>
            <WorkshopServicePerformance role={currentRole} ccmId={currentUser?.ccmId} onExportFiltersChange={setWorkshopExportFilters} />
          </Suspense>
        ) : activeView === 'Free-Service Import' || activeView.startsWith('Free-Service Customer ·') || activeView.startsWith('Free-Service Follow-up ·') ? (
          <section className="customer-workspace">
            <section className="panel service-empty" role="status">
              <div className="panel-header"><h3>{activeView === 'Free-Service Import' ? 'Import is not available yet' : 'Free-Service customer workflow is not available yet'}</h3></div>
              <p>{activeView === 'Free-Service Import'
                ? 'This page is a placeholder. Customer file upload, processing, and allocation are not implemented.'
                : 'This category is a placeholder. Customer eligibility and customer lists will be added in a later phase.'}</p>
            </section>
          </section>
        ) : activeView === 'Imports' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <ImportsPanel
              canImport={canImport}
              changeImportHistoryCcm={changeImportHistoryCcm}
              confirmPermanentDeletion={confirmPermanentDeletion}
              currentRole={currentRole}
              displayedImports={displayedImports}
              importCcmId={importCcmId}
              importError={importError}
              importFile={importFile}
              importHistoryCcmId={importHistoryCcmId}
              importHistoryCcms={importHistoryCcms}
              importMessage={importMessage}
              importRecoverySaving={importRecoverySaving}
              importRequestKeyRef={importRequestKeyRef}
              importResult={importResult}
              importRollbackBatch={importRollbackBatch}
              importRollbackError={importRollbackError}
              importRollbackSaving={importRollbackSaving}
              importUploading={importUploading}
              importsLoading={importsLoading}
              importsMoreLoading={importsMoreLoading}
              importsHasMore={importsHasMore}
              loadMoreImportHistory={loadMoreImportHistory}
              masterListCcms={masterListCcms}
              openPermanentDeletionPreview={openPermanentDeletionPreview}
              permanentDeletion={permanentDeletion}
              permanentDeletionError={permanentDeletionError}
              permanentDeletionPreviewLoading={permanentDeletionPreviewLoading}
              permanentDeletionSaving={permanentDeletionSaving}
              recoverImport={recoverImport}
              rollbackImport={rollbackImport}
              setImportCcmId={setImportCcmId}
              setImportFile={setImportFile}
              setImportMessage={setImportMessage}
              setImportRollbackBatch={setImportRollbackBatch}
              setImportRollbackError={setImportRollbackError}
              setPermanentDeletion={setPermanentDeletion}
              setPermanentDeletionError={setPermanentDeletionError}
              submitImport={submitImport}
            />
          </Suspense>
        ) : activeView === 'Appointments' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <AppointmentsPanel
              appointmentDeletingId={appointmentDeletingId}
              appointmentError={appointmentError}
              appointmentForm={appointmentForm}
              appointmentFormOpen={appointmentFormOpen}
              appointmentMessage={appointmentMessage}
              appointmentSaving={appointmentSaving}
              appointments={appointments}
              appointmentsLoading={appointmentsLoading}
              callError={callError}
              changeAppointmentStatus={changeAppointmentStatus}
              currentRole={currentRole}
              customerPanel={customerPanel}
              customers={appointmentPicker.customers}
              customerSearch={appointmentPicker.search}
              setCustomerSearch={appointmentPicker.setSearch}
              customersLoading={appointmentPicker.loading}
              customersError={appointmentPicker.error}
              customersHasMore={appointmentPicker.hasMore}
              loadMoreCustomers={appointmentPicker.loadMore}
              dayAppointments={dayAppointments}
              deleteAppointment={deleteAppointment}
              openCustomerProfile={openCustomerProfile}
              renderCustomerActionPanel={renderCustomerActionPanel}
              selectedDay={selectedDay}
              setAppointmentForm={setAppointmentForm}
              setAppointmentFormOpen={setAppointmentFormOpen}
              setSelectedDay={setSelectedDay}
              submitAppointment={submitAppointment}
              weekDays={weekDays}
            />
          </Suspense>
        ) : activeView === 'Master list' ? (
          <Suspense fallback={<SectionSkeleton />}>
            <MasterCallListPanel
              callError={callError}
              callMessage={callMessage}
              currentRole={currentRole}
              customerPanel={customerPanel}
              loadMoreMasterList={loadMoreMasterList}
              masterEntryForm={masterEntryForm}
              masterEntryFormOpen={masterEntryFormOpen}
              masterEntrySaving={masterEntrySaving}
              masterListCcms={masterListCcms}
              masterListCreFilter={masterListCreFilter}
              masterListCres={masterListCres}
              masterListDueFilter={masterListDueFilter}
              masterListError={masterListError}
              masterListLoading={masterListLoading}
              masterListLoadingMore={masterListLoadingMore}
              masterListMessage={masterListMessage}
              masterListPageInfo={masterListPageInfo}
              masterListRepairFilter={masterListRepairFilter}
              masterListContactFilter={masterListContactFilter}
              masterListSearch={masterListSearch}
              masterListTeam={masterListTeam}
              masterDateFilters={masterDateFilters}
              changeMasterDateFilter={changeMasterDateFilter}
              masterRecords={masterRecords}
              renderCustomerActionPanel={renderCustomerActionPanel}
              renderMasterCallTable={renderMasterCallTable}
              setMasterEntryForm={setMasterEntryForm}
              setMasterEntryFormOpen={setMasterEntryFormOpen}
              setMasterListCreFilter={setMasterListCreFilter}
              setMasterListDueFilter={setMasterListDueFilter}
              setMasterListRepairFilter={setMasterListRepairFilter}
              setMasterListContactFilter={setMasterListContactFilter}
              setMasterListSearch={setMasterListSearch}
              setMasterListTeam={changeMasterListTeam}
              submitMasterEntry={submitMasterEntry}
            />
          </Suspense>
        ) : activeView === 'Customers' || activeView in followUpViews || activeView in dueViews ? (
          <Suspense fallback={<SectionSkeleton />}>
            <CustomerListsPanel
              activeView={activeView}
              callError={callError}
              callFromFollowUp={callFromFollowUp}
              callMessage={callMessage}
              calls={calls}
              canCreateCustomer={canCreateCustomer}
              changeFollowUpStatus={changeFollowUpStatus}
              currentRole={currentRole}
              currentUser={currentUser}
              customerError={customerError}
              customerForm={customerForm}
              customerFormOpen={customerFormOpen}
              customerMessage={customerMessage}
              customerPanel={customerPanel}
              customerSaving={customerSaving}
              customers={customers}
              customersLoading={customersLoading}
              customersLoadingMore={customersLoadingMore}
              customersPageInfo={customersPageInfo}
              loadMoreCustomers={loadMoreCustomers}
              dueError={dueError}
              dueIssues={dueIssues}
              dueLoading={dueLoading}
              dueLoadingMore={dueLoadingMore}
              duePageInfo={duePageInfo}
              dueRecords={dueRecords}
              dueSearch={dueSearch}
              followUpError={followUpError}
              followUpPageInfo={followUpPageInfo}
              followUpSearch={followUpSearch}
              followUpServiceKind={followUpServiceKind}
              workshopTimeZone={workshopTimeZone}
              followUps={followUps}
              followUpsLoading={followUpsLoading}
              followUpsLoadingMore={followUpsLoadingMore}
              loadMoreDueData={loadMoreDueData}
              loadMoreFollowUps={loadMoreFollowUps}
              openCustomerProfile={openCustomerProfile}
              openDueCustomer={openDueCustomer}
              renderAccordionFilters={renderAccordionFilters}
              renderCustomerActionPanel={renderCustomerActionPanel}
              renderMasterCallTable={renderMasterCallTable}
              renderServiceListTable={renderServiceListTable}
              setCustomerForm={setCustomerForm}
              setCustomerFormOpen={setCustomerFormOpen}
              setDueSearch={setDueSearch}
              setFollowUpSearch={setFollowUpSearch}
              submitCustomer={submitCustomer}
              updateCustomerField={updateCustomerField}
              updateVehicleField={updateVehicleField}
              visibleDueRecords={visibleDueRecords}
              visibleFollowUpTableRecords={visibleFollowUpTableRecords}
              visibleFollowUps={visibleFollowUps}
            />
          </Suspense>
        ) : (
          <>
            {currentRole === 'FREE_SERVICE_CRE' ? (
            <Suspense fallback={<SectionSkeleton />}>
              <FreeServiceCreDashboard
                dashboardData={dashboardData}
              />
            </Suspense>
            ) : currentRole === 'CRE' ? (
            <Suspense fallback={<SectionSkeleton />}>
              <CreDashboard
                appointmentDeletingId={appointmentDeletingId}
                callError={callError}
                canAccessFreeService={canAccessFreeService}
                canAccessWarranty={canAccessWarranty}
                customerPanel={customerPanel}
                dashboardData={dashboardData}
                deleteAppointment={deleteAppointment}
                openCustomerProfile={openCustomerProfile}
                openDueCustomer={openDueCustomer}
                openDueList={openDueList}
                openFollowUpList={openFollowUpList}
                renderCustomerActionPanel={renderCustomerActionPanel}
                setActiveView={setActiveView}
                setAppointmentFormOpen={setAppointmentFormOpen}
              />
            </Suspense>
            ) : currentRole === 'CCM' ? (
            <Suspense fallback={<SectionSkeleton />}>
              <CcmDashboard
                allocationCres={allocationCres}
                appointmentDeletingId={appointmentDeletingId}
                callError={callError}
                dashboardData={dashboardData}
                deleteAppointment={deleteAppointment}
                freeServiceCres={freeServiceCres}
                openAllocations={openAllocations}
                openAppointments={openAppointments}
                openCustomerProfile={openCustomerProfile}
                openImports={openImports}
                openPerformanceBoard={openPerformanceBoard}
                openReports={openReports}
                quotaNotices={quotaNotices}
                setActiveView={setActiveView}
              />
            </Suspense>
            ) : currentRole === 'GM' ? (
            <Suspense fallback={<SectionSkeleton />}>
              <GmDashboard
                dashboardData={dashboardData}
                openAllocations={openAllocations}
                openImports={openImports}
                openReports={openReports}
                setActiveView={setActiveView}
              />
            </Suspense>
            ) : currentRole === 'ADMIN' ? (
            <Suspense fallback={<SectionSkeleton />}>
              <AdminDashboard
                dashboardData={dashboardData}
                openImports={openImports}
                openReports={openReports}
                openUserManagement={openUserManagement}
                setActiveView={setActiveView}
                startUserEdit={startUserEdit}
              />
            </Suspense>
            ) : (
            <Suspense fallback={<SectionSkeleton />}>
              <DefaultDashboard
                summary={summary}
              />
            </Suspense>
            )}
          </>
        )}
      </main>

      {appointmentConfirmDelete && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-delete-dialog-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !appointmentDeletingId) setAppointmentConfirmDelete(null);
          }}
        >
          <div className="modal-card">
            <h3 id="confirm-delete-dialog-title">Delete Appointment</h3>
            <p>
              Are you sure you want to delete the appointment for{' '}
              <strong>{appointmentConfirmDelete.customer || appointmentConfirmDelete.customerName}</strong>
              {appointmentConfirmDelete.vehicle ? ` (${appointmentConfirmDelete.vehicle})` : ''}?
            </p>
            <p className="modal-warning">
              This action cannot be undone and will remove the scheduled slot from the workshop queue.
            </p>
            <div className="form-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: 'calc(var(--crm-density-scale, 1) * 10px)', marginTop: 'calc(var(--crm-density-scale, 1) * 18px)' }}>
              <button
                type="button"
                className="outline-btn"
                disabled={Boolean(appointmentDeletingId)}
                onClick={() => setAppointmentConfirmDelete(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger-btn"
                disabled={Boolean(appointmentDeletingId)}
                onClick={() => confirmDeleteAppointment(appointmentConfirmDelete)}
              >
                {appointmentDeletingId ? 'Deleting…' : 'Delete Appointment'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
