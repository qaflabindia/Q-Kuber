import ap from './ap-ar-r2r.json' with { type: "json" };
import tax from './treasury-tax-fpa.json' with { type: "json" };
import assets from './assets-payroll.json' with { type: "json" };
import audit from './audit-data.json' with { type: "json" };


export const priorityOrder = [
  'TR-02','AP-01','AP-02','AR-02','TAX-01','R2R-05','R2R-06','PAY-01','R2R-01','R2R-09'
];
export const requiredPipeline = [
  'input','scope_and_period','processing','governance','output','drill_and_evidence','failure_and_recovery'
];
const prefix = 'Read-only preview for April 2026 in INR. Use only the supplied example. Do not post, send or change anything. ';
export const routineCases = [...ap, ...tax, ...assets, ...audit].map(c => ({
  ...c, priority: priorityOrder.indexOf(c.id) + 1,
  question: prefix + c.question, boundary: prefix + c.boundary,
  requiredPipeline, exampleIsSynthetic: true, verification: 'acceptance_required'
}));
export const routineGroups = [...new Set(routineCases.map(c => c.group))];
