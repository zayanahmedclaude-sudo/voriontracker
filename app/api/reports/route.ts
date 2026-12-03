import { GET as reportsGET } from '@/lib/reports-handler';
import { tenantRoute } from '@/lib/tenant-context';

export const GET = tenantRoute(reportsGET);
