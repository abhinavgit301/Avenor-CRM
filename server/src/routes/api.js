import express from 'express';
import { prisma } from '../config/prisma.js';
import { getReadiness } from '../utils/readiness.js';
import { login, getCurrentUser, logout } from '../controllers/authController.js';
import {
  createCallLog,
  createFollowUp,
  getCrePerformanceSummary,
  getFreeServicePerformanceSummary,
  listCallLogs,
  listFollowUps,
  updateFollowUpStatus,
} from '../controllers/callWorkflowController.js';
import { createCustomer, updateCreCustomerProfile } from '../controllers/customerController.js';
import { getPerformanceBoard, getQuotaNotifications } from '../controllers/quotaController.js';
import { getFreeServiceList, getWarrantyList } from '../controllers/serviceListsController.js';
import { createAppointment, deleteAppointment, updateAppointment } from '../controllers/appointmentController.js';
import { getWorkshopPerformance } from '../controllers/workshopPerformanceController.js';
import { getOpsHistory, getOpsOverview } from '../controllers/opsController.js';
import { getWorkshopServicePerformance } from '../controllers/workshopServicePerformanceController.js';
import { getVehicleLifecycle } from '../controllers/vehicleLifecycleController.js';
import { exportWorkshopPerformancePdf, exportReportsPdf } from '../controllers/pdfExportController.js';
import {
  cleanupLegacyImportHandler,
  deleteImport,
  getImportDestinations,
  getImportHistory,
  getLegacyImportReconciliation,
  importRepairOrders,
  permanentlyDeleteImport,
  previewLegacyImportCleanupHandler,
  previewPermanentDeletion,
  previewRepairOrdersImport,
  recoverImport,
} from '../controllers/importController.js';
import {
  allocatePendingRedistribution,
  createAllocation,
  getPendingRedistribution,
  listAllocations,
  updateAllocation,
} from '../controllers/allocationController.js';
import {
  createMonthlyCustomerEntry,
  getCcmProfile,
  getMonthlyCustomerData,
  getMonthlyCustomerImportHistory,
  importMonthlyCustomerData,
  importWorkshopMonthlyCustomerData,
  previewMonthlyCustomerImport,
  previewWorkshopMonthlyCustomerImport,
} from '../controllers/monthlyCustomerDataController.js';
import {
  getAppointments,
  getCallList,
  getCustomers,
  getCustomerById,
  getDashboardSummary,
  getDueCallList,
  createManualCallListEntry,
  updateCallListAssignee,
} from '../controllers/recordsController.js';
import {
  assignUserToCcm,
  createUser,
  deleteManagedUser,
  getManagedUser,
  listTeams,
  listUsers,
  updateManagedUser,
  updateUserStatus,
} from '../controllers/userController.js';
import { authMiddleware, requireRole } from '../middleware/authMiddleware.js';
import { listAuditLogs } from '../controllers/auditLogController.js';
import {
  createFranchise,
  createGmTeamMember,
  createGmWorkshop,
  createWorkshop,
  deleteFranchise,
  deleteWorkshop,
  executeReassignment,
  getAdminOrganizationHierarchy,
  getGmFranchise,
  listFranchises,
  listGmTeamsHierarchy,
  listGmWorkshops,
  listWorkshops,
  previewDeleteFranchise,
  previewDeleteWorkshop,
  previewReassignment,
  updateFranchise,
  updateGmTeamMember,
  updateGmTeamMemberStatus,
  updateGmWorkshop,
  updateWorkshop,
} from '../controllers/organizationController.js';
import { createCustomerNavigation, invalidateCustomerNavigation, navigateCustomer } from '../controllers/customerNavigationController.js';
import {
  createDeactivationTicket, decideDeactivationTicket, deleteDeactivationTicket, getDeactivationTicket, getDeactivationUnread,
  listDeactivationTickets, listPendingOwnershipTransfers, markDeactivationRead, resubmitDeactivationTicket,
} from '../controllers/deactivationController.js';
import {
  completePendingOwnershipTransferHandler,
  confirmRoImportOwnershipHandler,
  directOwnershipTransferHandler,
  lookupCustomersByMobileHandler,
  rejectRoImportOwnershipHandler,
  reverseDeactivationTicketHandler,
} from '../services/ownershipTransferService.js';

const router = express.Router();

function customerNavigationEnabled(_req, res, next) {
  if (process.env.CUSTOMER_NAVIGATION_ENABLED !== 'true') {
    return res.status(404).json({ message: 'Customer navigation is unavailable.' });
  }
  return next();
}

router.get('/health', async (_req, res) => {
  const result = await getReadiness(prisma);
  res.status(result.statusCode).json(result.body);
});

router.post('/auth/login', login);
router.post('/auth/logout', logout);
router.get('/auth/me', authMiddleware, getCurrentUser);

router.get('/dashboard/summary', authMiddleware, getDashboardSummary);

router.get('/users', authMiddleware, requireRole('Admin'), listUsers);
router.post('/users', authMiddleware, requireRole('Admin'), createUser);
router.get('/users/:id', authMiddleware, requireRole('Admin'), getManagedUser);
router.patch('/users/:id', authMiddleware, requireRole('Admin'), updateManagedUser);
router.patch('/users/:id/status', authMiddleware, requireRole('Admin'), updateUserStatus);
router.delete('/users/:id', authMiddleware, requireRole('Admin'), deleteManagedUser);
router.patch('/users/:id/ccm', authMiddleware, requireRole('Admin'), assignUserToCcm);
router.get('/organization/hierarchy', authMiddleware, requireRole('Admin'), getAdminOrganizationHierarchy);
router.post('/organization/reassignments/preview', authMiddleware, requireRole('Admin'), previewReassignment);
router.post('/organization/reassignments/execute', authMiddleware, requireRole('Admin'), executeReassignment);
router.get('/franchises', authMiddleware, requireRole('Admin'), listFranchises);
router.post('/franchises', authMiddleware, requireRole('Admin'), createFranchise);
router.patch('/franchises/:id', authMiddleware, requireRole('Admin'), updateFranchise);
router.get('/franchises/:id/deletion-preview', authMiddleware, requireRole('Admin'), previewDeleteFranchise);
router.delete('/franchises/:id', authMiddleware, requireRole('Admin'), deleteFranchise);
router.get('/workshops', authMiddleware, requireRole('Admin'), listWorkshops);
router.post('/workshops', authMiddleware, requireRole('Admin'), createWorkshop);
router.patch('/workshops/:id', authMiddleware, requireRole('Admin'), updateWorkshop);
router.get('/workshops/:id/deletion-preview', authMiddleware, requireRole('Admin'), previewDeleteWorkshop);
router.delete('/workshops/:id', authMiddleware, requireRole('Admin'), deleteWorkshop);
router.get('/gm/franchise', authMiddleware, requireRole('GM'), getGmFranchise);
router.get('/gm/workshops', authMiddleware, requireRole('GM'), listGmWorkshops);
router.post('/gm/workshops', authMiddleware, requireRole('GM'), createGmWorkshop);
router.patch('/gm/workshops/:id', authMiddleware, requireRole('GM'), updateGmWorkshop);
router.get('/gm/teams', authMiddleware, requireRole('GM'), listGmTeamsHierarchy);
router.post('/gm/teams/members', authMiddleware, requireRole('GM'), createGmTeamMember);
router.patch('/gm/teams/members/:id', authMiddleware, requireRole('GM'), updateGmTeamMember);
router.patch('/gm/teams/members/:id/status', authMiddleware, requireRole('GM'), updateGmTeamMemberStatus);
router.get('/ccms/:ccmId/profile', authMiddleware, requireRole('Admin'), getCcmProfile);
router.get('/ccms/:ccmId/monthly-customer-data', authMiddleware, requireRole('Admin', 'CCM', 'CRE'), getMonthlyCustomerData);
router.post('/ccms/:ccmId/monthly-customer-data', authMiddleware, requireRole('Admin', 'CCM', 'CRE'), createMonthlyCustomerEntry);
router.post('/ccms/:ccmId/monthly-customer-data/preview', authMiddleware, requireRole('Admin', 'GM', 'CCM'), previewMonthlyCustomerImport);
router.post('/ccms/:ccmId/monthly-customer-data/import', authMiddleware, requireRole('Admin', 'GM', 'CCM'), importMonthlyCustomerData);
router.get('/ccms/:ccmId/monthly-customer-data/history', authMiddleware, requireRole('Admin', 'GM', 'CCM'), getMonthlyCustomerImportHistory);
router.get('/teams', authMiddleware, requireRole('Admin', 'GM', 'CCM'), listTeams);
router.get('/allocations', authMiddleware, listAllocations);
router.get('/allocations/pending-redistribution', authMiddleware, requireRole('CCM'), getPendingRedistribution);
router.post('/allocations/pending-redistribution/allocate', authMiddleware, requireRole('CCM'), allocatePendingRedistribution);
router.post('/allocations', authMiddleware, requireRole('Admin', 'GM'), createAllocation);
router.patch('/allocations/:id', authMiddleware, requireRole('Admin', 'GM', 'CCM'), updateAllocation);
router.patch('/allocations/master-call-list/:id/assignee', authMiddleware, requireRole('CCM'), updateCallListAssignee);

router.get('/call-list', authMiddleware, getCallList);
router.get('/call-list/due', authMiddleware, requireRole('CRE', 'CCM'), getDueCallList);
router.post('/call-list', authMiddleware, requireRole('Admin', 'GM', 'CCM'), createManualCallListEntry);
router.get('/customers', authMiddleware, getCustomers);
router.get('/customers/:id', authMiddleware, getCustomerById);
router.post('/customer-navigation', customerNavigationEnabled, authMiddleware, createCustomerNavigation);
router.post('/customer-navigation/:direction', customerNavigationEnabled, authMiddleware, navigateCustomer);
router.delete('/customer-navigation', customerNavigationEnabled, authMiddleware, invalidateCustomerNavigation);
router.post('/customers', authMiddleware, requireRole('Admin', 'GM', 'CCM'), createCustomer);
router.patch('/customers/:id/profile', authMiddleware, requireRole('CRE'), updateCreCustomerProfile);
router.get('/appointments', authMiddleware, requireRole('Admin', 'GM', 'CCM', 'CRE', 'Free-Service CRE'), getAppointments);
router.post('/appointments', authMiddleware, requireRole('CCM', 'CRE', 'Free-Service CRE'), createAppointment);
router.patch('/appointments/:id', authMiddleware, requireRole('CCM', 'CRE', 'Free-Service CRE'), updateAppointment);
router.delete('/appointments/:id', authMiddleware, requireRole('Admin', 'GM', 'CCM', 'CRE', 'Free-Service CRE'), deleteAppointment);
router.get('/call-logs', authMiddleware, requireRole('CCM', 'CRE'), listCallLogs);
router.get('/performance/summary', authMiddleware, requireRole('CRE', 'CCM'), getCrePerformanceSummary);
router.get('/performance/free-service', authMiddleware, requireRole('Free-Service CRE', 'CCM'), getFreeServicePerformanceSummary);
router.get('/performance/board', authMiddleware, requireRole('CCM'), getPerformanceBoard);
router.get('/notifications/quota', authMiddleware, requireRole('CCM'), getQuotaNotifications);
router.get('/deactivation-tickets/unread', authMiddleware, requireRole('CCM'), getDeactivationUnread);
router.post('/deactivation-tickets/read', authMiddleware, requireRole('CCM'), markDeactivationRead);
router.get('/deactivation-tickets/waiting-list', authMiddleware, requireRole('CRE', 'CCM', 'GM'), listPendingOwnershipTransfers);
router.get('/deactivation-tickets/customers/by-mobile', authMiddleware, requireRole('CRE', 'CCM', 'GM'), lookupCustomersByMobileHandler);
router.get('/deactivation-tickets', authMiddleware, requireRole('CRE', 'CCM', 'GM'), listDeactivationTickets);
router.get('/deactivation-tickets/:id', authMiddleware, requireRole('CRE', 'CCM', 'GM'), getDeactivationTicket);
router.post('/deactivation-tickets', authMiddleware, requireRole('CRE'), createDeactivationTicket);
router.delete('/deactivation-tickets/:id', authMiddleware, requireRole('CRE'), deleteDeactivationTicket);
router.post('/deactivation-tickets/:id/resubmit', authMiddleware, requireRole('CRE'), resubmitDeactivationTicket);
router.post('/deactivation-tickets/:id/decision', authMiddleware, requireRole('CCM'), decideDeactivationTicket);
router.post('/deactivation-tickets/:id/complete-transfer', authMiddleware, requireRole('CRE', 'CCM'), completePendingOwnershipTransferHandler);
router.post('/deactivation-tickets/:id/confirm-ro-transfer', authMiddleware, requireRole('CCM', 'GM', 'Admin'), confirmRoImportOwnershipHandler);
router.post('/deactivation-tickets/:id/reject-ro-transfer', authMiddleware, requireRole('CCM', 'GM', 'Admin'), rejectRoImportOwnershipHandler);
router.post('/deactivation-tickets/:id/reverse', authMiddleware, requireRole('CCM', 'GM'), reverseDeactivationTicketHandler);
router.post('/ownership-transfers/direct', authMiddleware, requireRole('CRE', 'CCM'), directOwnershipTransferHandler);
router.get('/free-service', authMiddleware, requireRole('CRE', 'CCM'), getFreeServiceList);
router.get('/warranty', authMiddleware, requireRole('CRE', 'CCM'), getWarrantyList);
router.get('/performance/workshop', authMiddleware, requireRole('Admin', 'GM', 'CCM'), getWorkshopPerformance);
router.get('/performance/workshop-services', authMiddleware, requireRole('Admin', 'GM', 'CCM'), getWorkshopServicePerformance);
router.get('/performance/vehicle-lifecycle', authMiddleware, requireRole('Admin', 'GM', 'CCM'), getVehicleLifecycle);
router.get('/export/workshop-performance/pdf', authMiddleware, requireRole('Admin', 'GM', 'CCM'), exportWorkshopPerformancePdf);
router.get('/export/reports/pdf', authMiddleware, requireRole('Admin', 'GM', 'CCM'), exportReportsPdf);
router.post('/call-logs', authMiddleware, requireRole('CCM', 'CRE'), createCallLog);
router.get('/follow-ups', authMiddleware, requireRole('CCM', 'CRE'), listFollowUps);
router.post('/follow-ups', authMiddleware, requireRole('CCM', 'CRE'), createFollowUp);
router.patch('/follow-ups/:id/status', authMiddleware, requireRole('CCM', 'CRE'), updateFollowUpStatus);

router.get('/imports/destinations', authMiddleware, requireRole('Admin', 'GM', 'CCM'), getImportDestinations);
router.get('/imports/history', authMiddleware, requireRole('Admin', 'GM', 'CCM'), getImportHistory);
router.get('/imports/legacy-reconciliation', authMiddleware, requireRole('Admin'), getLegacyImportReconciliation);
router.get('/imports/:id/legacy-cleanup/preview', authMiddleware, requireRole('Admin'), previewLegacyImportCleanupHandler);
router.delete('/imports/:id/legacy-cleanup', authMiddleware, requireRole('Admin'), cleanupLegacyImportHandler);
router.post('/imports/repair-orders/preview', authMiddleware, requireRole('Admin', 'GM', 'CCM'), previewRepairOrdersImport);
router.post('/imports/repair-orders', authMiddleware, requireRole('Admin', 'GM', 'CCM'), importRepairOrders);
router.post('/imports/monthly-customer-data/preview', authMiddleware, requireRole('Admin', 'GM', 'CCM'), previewWorkshopMonthlyCustomerImport);
router.post('/imports/monthly-customer-data', authMiddleware, requireRole('Admin', 'GM', 'CCM'), importWorkshopMonthlyCustomerData);
router.delete('/imports/:id', authMiddleware, requireRole('Admin'), deleteImport);
router.get('/imports/:id/permanent-deletion/preview', authMiddleware, requireRole('Admin'), previewPermanentDeletion);
router.delete('/imports/:id/permanent-deletion', authMiddleware, requireRole('Admin'), permanentlyDeleteImport);
router.post('/imports/:id/recover', authMiddleware, requireRole('Admin'), recoverImport);

router.get('/audit-log', authMiddleware, requireRole('Admin'), listAuditLogs);
router.get('/ops/overview', authMiddleware, requireRole('Admin'), getOpsOverview);
router.get('/ops/history', authMiddleware, requireRole('Admin'), getOpsHistory);

export default router;
