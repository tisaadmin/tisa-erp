import { SiteDetail } from './pages/SiteDetail';
import { TallyReconPage } from './pages/TallyRecon';
import { RaImportPage } from './pages/RaImport';
import { CostingSettingsPage } from './components/QuoteCosting';
import { Navigate, Route, Routes } from 'react-router-dom';
import Layout from './components/Layout';
import { Spinner } from './components/ui';
import { useAuth } from './lib/auth';
import Login, { SetPassword } from './pages/Login';
import Dashboard from './pages/Dashboard';
import { ProjectsPage } from './pages/Projects';
import { AmcPage, ClientDetail, ClientsPage, DepartmentsPage, InventoryPage, LeadsPage, SitesPage, UsersPage, VendorsPage } from './pages/Masters';
import { ChallanDetail, ChallansPage, NewChallan, OrderDetail, OrderEditor, OrdersPage, QuotationDetail, QuotationEditor, QuotationsPage } from './pages/Sales';
import { OrderImportPage } from './pages/OrderImport';
import { BoqImportPage } from './pages/BoqImport';
import { QuantityRulesPage, QuoteGeneratorSettingsPage, TakeoffEditor, TakeoffsPage } from './pages/QuoteGenerator';
import { OrderBulkImportPage } from './pages/OrderBulkImport';
import { CleanupPage } from './pages/Cleanup';
import { TestDataPage } from './pages/TestData';
import { TaskDetail, TasksPage } from './pages/Tasks';
import { MessagesPage } from './pages/Messages';
import { HolidaysPage, PayrollPage, PayslipsPage } from './pages/Payroll';
import { AccessorySheetDetail, AccessorySheetsPage, AccessoryTemplatesPage } from './pages/Accessories';
import { GrnDetail, GrnsPage, PoDetail, PoEditor, PurchaseOrdersPage } from './pages/Purchase';
import { VendorBillDetail, VendorBillEditor, VendorBillsPage } from './pages/VendorBills';
import { InvoiceDetail, InvoiceEditor, InvoicesPage, ReceivablesPage } from './pages/Billing';
import { NewTicket, ServiceReportDetail, ServiceReportsPage, SitePhotosPage, TicketDetail, TicketsPage } from './pages/Service';
import { AttendancePage, ExpenseDetail, ExpenseEditor, ExpensesPage, RequisitionDetail, RequisitionsPage } from './pages/Field';
import { FieldsPage, ImportPage, RolesPage, SettingsPage, WorkflowPage } from './pages/Admin';

export default function App() {
  const { user, loading } = useAuth();
  if (loading) return <Spinner className="h-full items-center" />;
  if (!user) return <Login />;
  if (user.mustChangePassword) return <SetPassword />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="leads" element={<LeadsPage />} />
        <Route path="clients" element={<ClientsPage />} />
        <Route path="clients/:id" element={<ClientDetail />} />
        <Route path="sites" element={<SitesPage />} />
        <Route path="sites/:id" element={<SiteDetail />} />
        <Route path="quotations" element={<QuotationsPage />} />
        <Route path="quotations/new" element={<QuotationEditor />} />
        <Route path="quotations/:id" element={<QuotationDetail />} />
        <Route path="quotations/:id/edit" element={<QuotationEditor />} />
        <Route path="orders" element={<OrdersPage />} />
        <Route path="orders/new" element={<OrderEditor />} />
        <Route path="orders/:id/edit" element={<OrderEditor />} />
        <Route path="orders/import" element={<OrderImportPage />} />
        <Route path="quotations/import" element={<OrderImportPage mode="quote" />} />
        <Route path="quotations/boq" element={<BoqImportPage />} />
        <Route path="takeoffs" element={<TakeoffsPage />} />
        <Route path="takeoffs/new" element={<TakeoffEditor />} />
        <Route path="takeoffs/:id" element={<TakeoffEditor />} />
        <Route path="settings/quantity-rules" element={<QuantityRulesPage />} />
        <Route path="settings/quote-generator" element={<QuoteGeneratorSettingsPage />} />
        <Route path="orders/import-bulk" element={<OrderBulkImportPage />} />
        <Route path="orders/:id" element={<OrderDetail />} />
        <Route path="challans" element={<ChallansPage />} />
        <Route path="challans/new" element={<NewChallan />} />
        <Route path="challans/:id" element={<ChallanDetail />} />
        <Route path="invoices" element={<InvoicesPage />} />
        <Route path="invoices/new" element={<InvoiceEditor />} />
        <Route path="invoices/import-ra" element={<RaImportPage />} />
        <Route path="invoices/:id" element={<InvoiceDetail />} />
        <Route path="receivables" element={<ReceivablesPage />} />
        <Route path="purchase-orders" element={<PurchaseOrdersPage />} />
        <Route path="purchase-orders/new" element={<PoEditor />} />
        <Route path="purchase-orders/:id" element={<PoDetail />} />
        <Route path="purchase-orders/:id/edit" element={<PoEditor />} />
        <Route path="grns" element={<GrnsPage />} />
        <Route path="vendor-bills" element={<VendorBillsPage />} />
        <Route path="tally-recon" element={<TallyReconPage />} />
        <Route path="vendor-bills/new" element={<VendorBillEditor />} />
        <Route path="vendor-bills/:id" element={<VendorBillDetail />} />
        <Route path="vendor-bills/:id/edit" element={<VendorBillEditor />} />
        <Route path="grns/:id" element={<GrnDetail />} />
        <Route path="inventory" element={<InventoryPage />} />
        <Route path="vendors" element={<VendorsPage />} />
        <Route path="tasks" element={<TasksPage />} />
        <Route path="tasks/:id" element={<TaskDetail />} />
        <Route path="messages" element={<MessagesPage />} />
        <Route path="messages/:id" element={<MessagesPage />} />
        <Route path="tickets" element={<TicketsPage />} />
        <Route path="tickets/new" element={<NewTicket />} />
        <Route path="tickets/:id" element={<TicketDetail />} />
        <Route path="service-reports" element={<ServiceReportsPage />} />
        <Route path="service-reports/:id" element={<ServiceReportDetail />} />
        <Route path="amc" element={<AmcPage />} />
        <Route path="site-photos" element={<SitePhotosPage />} />
        <Route path="attendance" element={<AttendancePage />} />
        <Route path="holidays" element={<HolidaysPage />} />
        <Route path="payroll" element={<PayrollPage />} />
        <Route path="payslips" element={<PayslipsPage />} />
        <Route path="requisitions" element={<RequisitionsPage />} />
        <Route path="requisitions/:id" element={<RequisitionDetail />} />
        <Route path="expenses" element={<ExpensesPage />} />
        <Route path="expenses/new" element={<ExpenseEditor />} />
        <Route path="expenses/:id" element={<ExpenseDetail />} />
        <Route path="expenses/:id/edit" element={<ExpenseEditor />} />
        <Route path="users" element={<UsersPage />} />
        <Route path="departments" element={<DepartmentsPage />} />
        <Route path="projects" element={<ProjectsPage />} />
        <Route path="roles" element={<RolesPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="settings/fields" element={<FieldsPage />} />
        <Route path="settings/import" element={<ImportPage />} />
        <Route path="settings/workflow" element={<WorkflowPage />} />
        <Route path="settings/costing" element={<CostingSettingsPage />} />
        <Route path="settings/cleanup" element={<CleanupPage />} />
        <Route path="settings/test-data" element={<TestDataPage />} />
        <Route path="accessories" element={<AccessorySheetsPage />} />
        <Route path="accessories/templates" element={<AccessoryTemplatesPage />} />
        <Route path="accessories/:id" element={<AccessorySheetDetail />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
