import PDFDocument from 'pdfkit';
import { PDFDocument as PdfLibDocument } from 'pdf-lib';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, '../..');
const guidePath = path.join(repositoryRoot, 'client', 'public', 'user-guide.pdf');
const temporaryGuidePath = `${guidePath}.tmp`;
const pageWidth = 1190.55;
const pageHeight = 841.89;
const margin = 76;
const gutter = 44;
const columnWidth = (pageWidth - margin * 2 - gutter) / 2;
const palette = {
  ink: '#202a2f',
  teal: '#145a62',
  paleTeal: '#e7f0f1',
  paleBlue: '#d3e5e6',
  paper: '#ffffff',
  paleSlate: '#f7f8f8',
  rule: '#e2e7e8',
  slate: '#59666b',
  muted: '#738086',
  coral: '#d97862',
  green: '#24745b',
};

const guideSections = [
  {
    label: '01 / ACCESS',
    title: 'Sign in and find your way',
    lead: 'Begin at the CRM sign-in page and work only within the role assigned to your account.',
    columns: [
      [
        {
          title: 'Starting a session',
          copy: 'Sign in with the account supplied by your organization. If access fails, contact the designated CRM administrator or manager.',
          points: [
            'Do not share your password or leave an active session unattended.',
            'Sign out when you finish on a shared device.',
          ],
        },
        {
          title: 'Dashboard header',
          copy: 'The dashboard header provides a date and, for GM, CCM, and CRE, a direct link to this guide.',
          points: [
            'Use the main navigation to move between work areas.',
            'If a list is unavailable, confirm your role and assigned scope.',
          ],
        },
      ],
      [
        {
          title: 'Finding records',
          copy: 'Open the relevant customer or service list, then search and filter within that list.',
          points: [
            'Open a customer profile from the customer name when the link is available.',
            'Use the filters to narrow the results before paging through them.',
          ],
        },
        {
          title: 'When something looks wrong',
          copy: 'Use the on-screen error message as the first diagnostic clue.',
          points: [
            'Retry once after checking the selected date and filters.',
            'If the issue remains, report the role, page, action, and approximate time; do not send passwords or session tokens.',
          ],
        },
      ],
    ],
  },
  {
    label: '02 / GM',
    title: 'General Manager workspace',
    lead: 'Use organization-level views to monitor workload, customer activity, and workshop trends.',
    columns: [
      [
        {
          title: 'Review operations',
          copy: 'The GM workspace brings together dashboard indicators, customer work, and reporting areas permitted for the account.',
          points: [
            'Review customer and service lists to identify work that needs attention.',
            'Use reports and workshop analytics for broader operational trends.',
          ],
        },
        {
          title: 'Follow up with teams',
          copy: 'Use the relevant list or performance view to locate a team or work item before coordinating action.',
          points: [
            'Treat list status as workflow information, not a substitute for checking call history.',
            'Escalate access or data issues through the organization’s normal support path.',
          ],
        },
      ],
      [
        {
          title: 'Reports and exports',
          copy: 'Where available, reports provide summaries and server-generated PDF exports.',
          points: [
            'Choose the required reporting period and confirm the filters before exporting.',
            'Share exports only with people authorized to see customer or business data.',
          ],
        },
        {
          title: 'Data stewardship',
          copy: 'Use approved import and recovery workflows; do not alter production data directly.',
          points: [
            'Review import history and validation messages.',
            'Use rollback controls only after checking the selected batch and its impact.',
          ],
        },
      ],
    ],
  },
  {
    label: '03 / CCM',
    title: 'Customer Care Manager workspace',
    lead: 'Coordinate the team’s workload and use scoped views to support CREs.',
    columns: [
      [
        {
          title: 'Team workload',
          copy: 'CCM views help manage assigned customers, allocations, calls, follow-ups, and appointments.',
          points: [
            'Select the CRE when a view asks for a team member.',
            'Check the assignment and vehicle before reallocating work.',
          ],
        },
        {
          title: 'Calls and follow-ups',
          copy: 'Review call outcomes and the scheduled Call On date to understand what remains active.',
          points: [
            'A follow-up is its own record with a pending, completed, or cancelled state.',
            'Completing or cancelling a follow-up does not itself complete a service milestone.',
          ],
        },
      ],
      [
        {
          title: 'Performance and deactivation review',
          copy: 'Use Performance, Workshop Performance, and Deactivation to monitor team output and fleet changes.',
          points: [
            'Review CRE-Submitted Updates and RO-Import Updates in Deactivation -> Waiting List.',
            'Use Workshop Performance -> Vehicle Lifecycle to track permanent removals and ownership transfers.',
          ],
        },
        {
          title: 'Scope and access',
          copy: 'Team data is limited by the signed-in CCM’s authorized scope.',
          points: [
            'If a CRE or record is missing, verify team assignment and the selected filters.',
            'Do not use another person’s credentials to access their data.',
          ],
        },
      ],
    ],
  },
  {
    label: '04 / CRE',
    title: 'Customer Relations Executive workflow',
    lead: 'Work assigned records in a repeatable cycle: review, contact, record, and follow up.',
    columns: [
      [
        {
          title: 'Daily cycle',
          copy: 'Start with the due or assigned list that matches the work you are handling.',
          points: [
            'Review customer and vehicle details before calling.',
            'Record the attempt outcome and any useful follow-up information.',
            'Create a follow-up when another contact is required.',
          ],
        },
        {
          title: 'Appointments',
          copy: 'Use the appointment workflow when a customer agrees to a workshop visit.',
          points: [
            'Select the correct customer or vehicle when requested.',
            'Confirm the scheduled date and time before saving.',
          ],
        },
      ],
      [
        {
          title: 'Keep work current',
          copy: 'Use the relevant follow-up queue to revisit scheduled contact work.',
          points: [
            'A pending follow-up remains active until it is completed or cancelled.',
            'Use Complete only when the follow-up task is finished.',
            'Use Cancel when the planned follow-up should no longer remain active.',
          ],
        },
        {
          title: 'Deactivation and car sold',
          copy: 'Report sold, scrapped, or other inactive vehicles from the customer profile.',
          points: [
            'For Car Sold with a known buyer (mobile mandatory), ownership transfers immediately while preserving CCM/CRE allocations.',
            'For Car Sold with an unknown buyer, submit a deactivation ticket; once accepted it enters Waiting List -> CRE-Submitted Updates.',
          ],
        },
      ],
    ],
  },
  {
    label: '05 / LISTS',
    title: 'Customer lists and filters',
    lead: 'Choose the list that matches the work; filters narrow results without changing the underlying record.',
    columns: [
      [
        {
          title: 'Choose a work queue',
          copy: 'The CRM may provide One-Year Due, Six-Month Due, Free Service, Warranty, and follow-up lists.',
          points: [
            'Use the dedicated list for the service or follow-up type.',
            'Some records are visible only to the assigned team or role.',
          ],
        },
        {
          title: 'Search and refine',
          copy: 'Use customer and vehicle details to find a record, then apply available date or status filters.',
          points: [
            'All lists support a Contact status filter (Not contacted, Follow-up, Appointment, Contacted, Already serviced).',
            'Master Call List and follow-up date filters can use year, month, and day.',
            'Follow-up date filters use the scheduled Call On date.',
            'An empty result can mean no records match the full filter combination.',
          ],
        },
      ],
      [
        {
          title: 'Pagination',
          copy: 'Large lists can be split into pages or loaded in batches.',
          points: [
            'Use the list controls to view additional records.',
            'Changing a filter may reset the visible results to the first page.',
          ],
        },
        {
          title: 'Due dates and history',
          copy: 'Service eligibility and due dates are derived from the vehicle’s lifecycle and recorded service history.',
          points: [
            'A missing or invalid sale date may exclude a vehicle from a service list.',
            'A completed service milestone and its call status are separate pieces of information.',
          ],
        },
      ],
    ],
  },
  {
    label: '06 / MASTER CALL LIST',
    title: 'Working the Master Call List',
    lead: 'Use the Master Call List to review due work and maintain an accurate record of each call attempt.',
    columns: [
      [
        {
          title: 'Before calling',
          copy: 'Confirm the customer, vehicle, displayed due date, and assignment.',
          points: [
            'Use the customer profile when more context is needed.',
            'Check whether a previous appointment or follow-up is already recorded.',
          ],
        },
        {
          title: 'Record the result',
          copy: 'Save the call with the outcome that best describes the actual attempt.',
          points: [
            'Use Wrong Number when the number does not reach the intended customer.',
            'Use No Response when the customer did not answer.',
            'Record a follow-up or appointment only when one is actually agreed or needed.',
          ],
        },
      ],
      [
        {
          title: 'Understand status',
          copy: 'A call attempt and a milestone’s completion are not the same event.',
          points: [
            'A failed or unanswered attempt must not be treated as a completed service.',
            'Use the displayed last-call date and outcome as the latest attempt details.',
            'Check the service workflow to confirm whether the milestone itself is still pending.',
          ],
        },
        {
          title: 'Filter dates',
          copy: 'Use the date controls to focus on due records for a specific period.',
          points: [
            'Master-list date filters follow the displayed lifecycle-derived due date.',
            'Clear filters to return to the broader list.',
          ],
        },
      ],
    ],
  },
  {
    label: '07 / DUE SERVICE',
    title: 'One-Year and Six-Month service',
    lead: 'These lists help teams contact customers approaching the relevant periodic-service milestone.',
    columns: [
      [
        {
          title: 'Use the matching list',
          copy: 'Open One-Year Due or Six-Month Due according to the customer’s service cycle.',
          points: [
            'Review due information and vehicle details before starting a call.',
            'Use the most recent service history shown by the CRM to guide the conversation.',
          ],
        },
        {
          title: 'Log every attempt',
          copy: 'The call log records attempts and outcomes; it does not itself record that workshop service occurred.',
          points: [
            'No Response and Wrong Number are still valid logged attempts.',
            'Create a follow-up when another contact is planned.',
          ],
        },
      ],
      [
        {
          title: 'Appointment and service',
          copy: 'When a customer agrees to visit, record the appointment through the appointment workflow.',
          points: [
            'The scheduled visit is distinct from a completed service.',
            'Service completion depends on the applicable service record or milestone workflow.',
          ],
        },
        {
          title: 'Keep the record clear',
          copy: 'Use customer notes and outcomes to make the next contact understandable to the team.',
          points: [
            'Avoid recording assumptions as confirmed facts.',
            'Check the correct vehicle if a customer has multiple vehicles.',
          ],
        },
      ],
    ],
  },
  {
    label: '08 / FREE SERVICE',
    title: 'Free Service milestones and calls',
    lead: 'The call status is scoped to each free-service milestone and does not change the milestone state.',
    columns: [
      [
        {
          title: 'Milestone state',
          copy: 'A milestone can remain Pending until service completion is recorded through the service workflow.',
          points: [
            'Logging a call does not complete or alter the milestone.',
            'A follow-up’s Complete or Cancel action updates the follow-up record, not the milestone.',
          ],
        },
        {
          title: 'Call status rule',
          copy: 'A milestone shows Called only if at least one attempt for that milestone was answered.',
          points: [
            'No calls: Not called.',
            'Only No Response or Wrong Number attempts: Not called.',
            'An answered attempt followed by a failed attempt: Called.',
          ],
        },
      ],
      [
        {
          title: 'Latest attempt details',
          copy: 'The displayed last-call date and outcome still describe the latest attempt, even if an earlier attempt was answered.',
          points: [
            'A call for another milestone does not determine this milestone’s status.',
            'Review the milestone number before logging or checking a call.',
          ],
        },
        {
          title: 'Service history & status counts',
          copy: 'Eligible dated service visits are considered against the vehicle’s free-service schedule, and the top status cards count all matching records.',
          points: [
            'Pending, Follow-up, Contacted, and Already serviced totals cover the entire filtered list, not only the current 50-row page.',
            'Expired milestones are not made complete by a call or follow-up.',
          ],
        },
      ],
    ],
  },
  {
    label: '09 / WARRANTY',
    title: 'Warranty customer workflow',
    lead: 'Use the Warranty list to review eligible vehicles, contact history, and any planned next action.',
    columns: [
      [
        {
          title: 'Review eligibility',
          copy: 'Check the vehicle and warranty information shown for the record before contacting the customer.',
          points: [
            'Warranty eligibility follows the vehicle’s recorded sale and lifecycle information.',
            'A missing or invalid source date may prevent a record from appearing.',
          ],
        },
        {
          title: 'Contact history',
          copy: 'Use the latest attempt details to understand the most recent contact result.',
          points: [
            'An unanswered or wrong-number attempt is not evidence that the customer was reached.',
            'Record a new outcome after each attempt.',
          ],
        },
      ],
      [
        {
          title: 'Next action',
          copy: 'When more contact is needed, create or manage a Warranty follow-up through its follow-up queue.',
          points: [
            'Confirm the scheduled Call On date.',
            'Complete or cancel the follow-up when its task is finished or no longer required.',
          ],
        },
        {
          title: 'Keep workflows distinct',
          copy: 'A warranty contact, a follow-up, and a workshop appointment are separate records.',
          points: [
            'Do not treat a call log as warranty repair completion.',
            'Use the appropriate service or repair record to confirm completed work.',
          ],
        },
      ],
    ],
  },
  {
    label: '10 / FOLLOW-UPS',
    title: 'Managing the Service follow-up queue',
    lead: 'Follow-ups track planned customer contact. Their status is separate from the service milestone or customer record.',
    columns: [
      [
        {
          title: 'Pending',
          copy: 'A pending follow-up remains in the active queue for the team to work.',
          points: [
            'Review the scheduled Call On date and the associated customer or vehicle.',
            'A follow-up created from another service workflow appears in its matching queue.',
          ],
        },
        {
          title: 'Complete',
          copy: 'Choose Complete after the follow-up task has been carried out.',
          points: [
            'The follow-up record changes to completed.',
            'Completing the follow-up does not, by itself, complete a free-service milestone.',
          ],
        },
      ],
      [
        {
          title: 'Cancel',
          copy: 'Choose Cancel when the planned follow-up should no longer remain active.',
          points: [
            'The follow-up record changes to cancelled and is no longer pending.',
            'Cancelling does not delete the service history or complete the milestone.',
          ],
        },
        {
          title: 'Call from the queue',
          copy: 'Where the call action is available, open it from the follow-up row to log the contact.',
          points: [
            'Confirm the displayed customer before saving.',
            'Pending follow-ups appear as Not contacted in follow-up queues; same-day reschedules update the time in place and stay Not contacted.',
            'Scheduling a follow-up on a different day marks the earlier day as Follow-up and creates a new Not contacted entry on the new date.',
          ],
        },
      ],
    ],
  },
  {
    label: '11 / CUSTOMER WORK',
    title: 'Customer profiles and appointments',
    lead: 'Use a profile for customer context and the appointment workflow for a confirmed workshop visit.',
    columns: [
      [
        {
          title: 'Customer profile',
          copy: 'Open the profile from a linked customer name when you need details beyond the list row.',
          points: [
            'Confirm the vehicle belongs to the customer you intend to contact.',
            'Review the available call history and service information.',
            'Use previous/next profile navigation when it is available in your deployment.',
          ],
        },
        {
          title: 'Profile updates',
          copy: 'Save only verified customer details through the profile edit workflow.',
          points: [
            'Check the values before saving.',
            'Avoid entering sensitive information that is not required for CRM work.',
          ],
        },
      ],
      [
        {
          title: 'Appointments',
          copy: 'Use New Appointment or the available appointment action to record an agreed visit.',
          points: [
            'Select the right customer and vehicle if prompted.',
            'Enter the agreed date and time.',
            'A scheduled appointment is not a completed repair or service.',
          ],
        },
        {
          title: 'After booking',
          copy: 'Confirm the saved appointment appears with the intended customer and schedule.',
          points: [
            'If the date or customer is wrong, correct it using the available workflow.',
            'Use the call log separately to record how the appointment was arranged.',
          ],
        },
      ],
    ],
  },
  {
    label: '12 / PERFORMANCE',
    title: 'Performance and call activity heatmap',
    lead: 'Use the period controls to review daily or monthly targets alongside the 12-month Call activity grid.',
    screenRef: 'performance-heatmap',
    columns: [
      [
        {
          title: 'Choose a period',
          copy: 'Performance can show daily or monthly views, subject to role and selected CRE.',
          points: [
            'CCM users select a CRE before reviewing that person’s activity.',
            'Use the date, month, and range controls to inspect a day or month.',
          ],
        },
        {
          title: 'Read the summary',
          copy: 'Summary KPIs describe the selected period and include Customer reach, Appointments set, and Appointment turnover.',
          points: [
            'Customer reach counts each assigned customer once for the month.',
            'Appointments set are based on the relevant call activity.',
          ],
        },
      ],
      [
        {
          title: 'Call activity & Calls per day',
          copy: 'The Call activity box replaces the single-day call table with a 12-month contribution heatmap.',
          points: [
            'Calls per day shows average calls per active day, plus Active days and Streak.',
            'Hover any square to inspect calls and pickups for that date.',
          ],
        },
        {
          title: 'Workshop Performance & Lifecycle',
          copy: 'Includes Load Analysis, Load Trend, MTD Load, and Vehicle Lifecycle tabs.',
          points: [
            'Vehicle Lifecycle tracks permanent removals and Net physical fleet change.',
            'Export PDF generates the 3-page Load Analysis, Load Trend, and MTD Load report.',
          ],
        },
      ],
    ],
  },
  {
    label: '13 / IMPORTS AND REPORTS',
    title: 'Imports, history, and reporting',
    lead: 'Select the target Franchise and Workshop first, then upload, validate, and preview CSV or XLSX files.',
    screenRef: 'imports-target',
    columns: [
      [
        {
          title: 'Before an import',
          copy: 'Choose the destination Franchise (for Admin) and Workshop before uploading a CSV or XLSX file.',
          points: [
            'Clicking or dropping a file before selecting a Workshop highlights the missing field in red and prompts you first.',
            'Review validation messages and column mappings before running Preview Import.',
          ],
        },
        {
          title: 'RO imports & ownership queue',
          copy: 'When an RO import finds a different customer for an active VIN, the import continues without overwriting the owner.',
          points: [
            'Review candidate ownership updates in Deactivation -> Waiting List -> RO-Import Updates.',
            'Confirm to transfer ownership (preserving VIN and allocations) or Reject to keep the current owner.',
          ],
        },
      ],
      [
        {
          title: 'Reports',
          copy: 'Use report filters to select the required period and service categories.',
          points: [
            'Check the report period and scope before exporting.',
            'PDF exports can be used for operational summaries where permitted.',
          ],
        },
        {
          title: 'Recovery',
          copy: 'Rollback and deletion operations can affect multiple records and may be irreversible.',
          points: [
            'Review the preview and confirmation details carefully.',
            'Ask an authorized administrator when the impact is unclear.',
          ],
        },
      ],
    ],
  },
  {
    label: '14 / TROUBLESHOOTING',
    title: 'Common questions and safe handling',
    lead: 'Use these checks before escalating a missing record, unexpected status, or slow page.',
    columns: [
      [
        {
          title: 'A record is missing',
          copy: 'Check that the intended list and period are selected.',
          points: [
            'Clear filters and search again.',
            'Confirm the role, team assignment, vehicle, and required source dates.',
            'Some service lists exclude ineligible or expired records by design.',
          ],
        },
        {
          title: 'A call status seems wrong',
          copy: 'Check the outcome and milestone attached to each attempt.',
          points: [
            'Free Service status is per milestone.',
            'No Response and Wrong Number alone do not count as an answered call.',
            'The latest outcome can be unanswered even when an earlier attempt was answered.',
          ],
        },
      ],
      [
        {
          title: 'A page is slow or times out',
          copy: 'Avoid repeatedly submitting the same action while a request is still processing.',
          points: [
            'Retry once after checking connectivity and filters.',
            'Report the page, action, time, and any on-screen error to support.',
            'Never include passwords, tokens, or session cookies in a support report.',
          ],
        },
        {
          title: 'Protect customer information',
          copy: 'CRM records contain business and customer data.',
          points: [
            'Use only your own authorized account.',
            'Share exports only with authorized recipients.',
            'Use organization-approved devices and storage.',
          ],
        },
      ],
    ],
  },
  {
    label: '15 / QUICK REFERENCE',
    title: 'Statuses at a glance',
    lead: 'Keep contact attempts, follow-up tasks, appointments, and service completion separate.',
    columns: [
      [
        {
          title: 'Free Service call status',
          copy: 'This is a derived contact status for an individual milestone.',
          points: [
            'No attempt or unanswered-only attempts: Not contacted.',
            'Follow-up, Appointment, Contacted, or Already serviced reflect the latest qualifying outcome.',
            'The milestone remains pending until its service workflow records completion.',
          ],
        },
        {
          title: 'Follow-up status',
          copy: 'This describes the planned contact task.',
          points: [
            'Pending: active in queue (displays Not contacted); same-day reschedules update time in place.',
            'Rescheduled: moved to another day (displays Follow-up on the original date).',
            'Completed / Cancelled: follow-up task finished or no longer active.',
          ],
        },
      ],
      [
        {
          title: 'Ownership & deactivation states',
          copy: 'Vehicle lifecycle separates ownership transfers from permanent fleet removals.',
          points: [
            'Car Sold (known buyer) transfers ownership directly; unknown buyer enters Waiting List -> CRE-Submitted Updates.',
            'RO-Import Updates holds import-detected buyer mismatches until confirmed or rejected.',
            'Car Scrapped and Other are permanent fleet removals shown in the Vehicle Lifecycle chart.',
          ],
        },
        {
          title: 'Keep this guide current',
          copy: 'Pages 1–16 provide the updated workflow and status guidance for this release.',
          points: [
            'The original remaining pages are retained after this revised section.',
            'If an older example differs from the current workflow, follow the updated steps in this section and the controls shown in your deployed CRM.',
          ],
        },
      ],
    ],
  },
];

function drawHeader(doc, section, title, lead, pageNumber) {
  doc.addPage({ size: [pageWidth, pageHeight], margin: 0 });
  doc.rect(0, 0, pageWidth, 14).fill(palette.teal);
  doc.font('Helvetica-Bold').fontSize(13).fillColor(palette.slate)
    .text('AVENOR | WORKSHOP CRM  /  USER GUIDE', margin, 42, { characterSpacing: 0.6 });
  doc.font('Helvetica-Bold').fontSize(13).fillColor(palette.coral)
    .text(section, margin, 95, { characterSpacing: 0.8 });
  doc.font('Helvetica-Bold').fontSize(37).fillColor(palette.ink)
    .text(title, margin, 125, { width: pageWidth - margin * 2 });
  doc.font('Helvetica').fontSize(17).fillColor(palette.muted)
    .text(lead, margin, 180, { width: pageWidth - margin * 2, lineGap: 4 });
  doc.moveTo(margin, 228).lineTo(pageWidth - margin, 228).lineWidth(1).strokeColor(palette.rule).stroke();
  drawFooter(doc, pageNumber);
}

function drawFooter(doc, pageNumber) {
  const y = pageHeight - 47;
  doc.moveTo(margin, y - 14).lineTo(pageWidth - margin, y - 14)
    .lineWidth(1).strokeColor(palette.rule).stroke();
  doc.font('Helvetica').fontSize(12).fillColor(palette.muted)
    .text('Operational guide  |  Updated December 2026', margin, y, { width: 500 });
  doc.font('Helvetica-Bold').fontSize(13).fillColor(palette.teal)
    .text(String(pageNumber).padStart(2, '0'), pageWidth - margin - 40, y, { width: 40, align: 'right' });
}

function drawBlock(doc, block, x, startY, width) {
  let y = startY;
  doc.font('Helvetica-Bold').fontSize(22).fillColor(palette.teal)
    .text(block.title, x, y, { width });
  y = doc.y + 8;
  if (block.copy) {
    doc.font('Helvetica').fontSize(16).fillColor(palette.slate)
      .text(block.copy, x, y, { width, lineGap: 5 });
    y = doc.y + 10;
  }
  for (const point of block.points || []) {
    doc.circle(x + 5, y + 11, 3).fill(palette.coral);
    doc.font('Helvetica').fontSize(15).fillColor(palette.ink)
      .text(point, x + 20, y, { width: width - 20, lineGap: 4 });
    y = doc.y + 8;
  }
  return y + 14;
}

function drawScreenReference(doc, kind, x, y, width, height) {
  doc.save();
  doc.roundedRect(x, y, width, height, 8).fillAndStroke('#f8fbfb', palette.paleBlue);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(palette.teal)
    .text('SCREEN REFERENCE', x + 14, y + 10, { characterSpacing: 0.7 });

  if (kind === 'performance-heatmap') {
    doc.font('Helvetica-Bold').fontSize(11).fillColor(palette.ink)
      .text('Call activity', x + 14, y + 22);
    doc.font('Helvetica').fontSize(8.5).fillColor(palette.muted)
      .text('807 calls · 19 Dec 2025 - 18 Dec 2026', x + 14, y + 35);

    const pills = [
      { label: 'CALLS PER DAY', val: '42.5', sub: 'avg / active day', primary: true },
      { label: 'ACTIVE DAYS', val: '19', sub: 'Logged days', primary: false },
      { label: 'STREAK', val: '4d', sub: 'Best: 6d', primary: false },
    ];
    pills.forEach((pill, i) => {
      const px = x + width - 415 + i * 136;
      const py = y + 8;
      doc.roundedRect(px, py, 128, 36, 5)
        .fillAndStroke(pill.primary ? '#eef8f7' : '#ffffff', pill.primary ? '#7ec8c2' : palette.rule);
      doc.font('Helvetica-Bold').fontSize(6.5).fillColor(palette.slate).text(pill.label, px + 8, py + 5);
      doc.font('Helvetica-Bold').fontSize(11).fillColor(palette.ink).text(pill.val, px + 8, py + 13);
      doc.font('Helvetica').fontSize(6.5).fillColor(palette.muted).text(pill.sub, px + 8, py + 26);
    });

    const shades = ['#edf2f4', '#cbe9e5', '#7ec8c2', '#2f9592', '#176b69'];
    const gridX = x + 28;
    const gridY = y + 48;
    for (let col = 0; col < 50; col += 1) {
      for (let row = 0; row < 5; row += 1) {
        const level = col > 42 ? ((col + row) % 4) + 1 : (col === 39 && row === 1 ? 1 : 0);
        doc.roundedRect(gridX + col * 10, gridY + row * 7, 5.5, 5.5, 1).fill(shades[level]);
      }
    }
    doc.font('Helvetica').fontSize(7.5).fillColor(palette.muted)
      .text('Less', x + width - 115, y + height - 13);
    shades.forEach((color, idx) => {
      doc.roundedRect(x + width - 90 + idx * 11, y + height - 13, 6.5, 6.5, 1).fill(color);
    });
    doc.font('Helvetica').fontSize(7.5).fillColor(palette.muted)
      .text('More', x + width - 34, y + height - 13);
  } else if (kind === 'imports-target') {
    doc.font('Helvetica-Bold').fontSize(10).fillColor(palette.ink)
      .text('1. Select Import Target', x + 14, y + 21);
    const boxW = (width - 44) / 2;
    doc.roundedRect(x + 14, y + 34, boxW, 21, 4).fillAndStroke('#ffffff', palette.rule);
    doc.font('Helvetica').fontSize(8).fillColor(palette.slate).text('Franchise*: Lakshmi Hyundai', x + 22, y + 41);
    doc.roundedRect(x + 28 + boxW, y + 34, boxW, 21, 4).fillAndStroke('#fef2f2', '#dc2626');
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#b91c1c').text('Workshop*: Select Workshop (Required)', x + 36 + boxW, y + 41);
    doc.roundedRect(x + 14, y + 59, width - 28, 16, 4).fill('#fef2f2');
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#b91c1c')
      .text('Please select a Workshop first before uploading a file.', x + 22, y + 64);
    doc.roundedRect(x + 14, y + 78, width - 28, 14, 4).dash(4, { space: 3 }).strokeColor('#cbd5e1').stroke().undash();
    doc.font('Helvetica').fontSize(7.5).fillColor(palette.muted)
      .text('2. Drop CSV or XLSX file here, or click to browse (blocked until target is selected)', x + 22, y + 82);
  }
  doc.restore();
}

function drawGuidePage(doc, section, pageNumber) {
  drawHeader(doc, section.label, section.title, section.lead, pageNumber);
  const columnX = [margin, margin + columnWidth + gutter];
  let bottom = 240;
  section.columns.forEach((blocks, index) => {
    let y = section.screenRef ? 240 : 255;
    for (const block of blocks) {
      y = drawBlock(doc, block, columnX[index], y, columnWidth);
    }
    bottom = Math.max(bottom, y);
  });
  if (section.screenRef) {
    const refHeight = 96;
    drawScreenReference(doc, section.screenRef, margin, bottom, pageWidth - margin * 2, refHeight);
    bottom += refHeight + 2;
  }
  if (bottom > pageHeight - 90) {
    throw new Error(`Guide content overflows page ${pageNumber}: ${section.title}`);
  }
}

function drawCover(doc) {
  doc.addPage({ size: [pageWidth, pageHeight], margin: 0 });
  doc.rect(0, 0, pageWidth, 16).fill(palette.teal);
  doc.rect(0, 16, pageWidth, 7).fill(palette.coral);
  doc.rect(margin, 88, 8, 205).fill(palette.teal);
  doc.font('Helvetica-Bold').fontSize(17).fillColor(palette.slate)
    .text('AVENOR | WORKSHOP CRM', margin + 34, 96, { characterSpacing: 1.1 });
  doc.font('Helvetica-Bold').fontSize(58).fillColor(palette.ink)
    .text('User Guide', margin + 34, 145);
  doc.font('Helvetica').fontSize(25).fillColor(palette.teal)
    .text('Customer care, service follow-up, and performance workflows', margin + 36, 226, {
      width: 820,
      lineGap: 6,
    });
  doc.font('Helvetica').fontSize(17).fillColor(palette.muted)
    .text('Updated December 2026  |  Roles: GM, CCM, CRE', margin + 36, 294);
  doc.moveTo(margin + 36, 355).lineTo(pageWidth - margin, 355)
    .lineWidth(2).strokeColor(palette.paleBlue).stroke();
  doc.font('Helvetica-Bold').fontSize(17).fillColor(palette.ink)
    .text('IN THIS GUIDE', margin + 36, 386, { characterSpacing: 0.8 });
  const contents = guideSections.map((section) => section.title);
  const contentsColumns = [contents.slice(0, 8), contents.slice(8)];
  contentsColumns.forEach((items, columnIndex) => {
    const x = margin + 36 + columnIndex * 525;
    let y = 428;
    const startIndex = columnIndex === 0 ? 1 : 9;
    items.forEach((title, index) => {
      doc.font('Helvetica-Bold').fontSize(15).fillColor(palette.coral)
        .text(String(startIndex + index).padStart(2, '0'), x, y, { width: 36 });
      doc.font('Helvetica').fontSize(16).fillColor(palette.slate)
        .text(title, x + 48, y, { width: 450 });
      y = doc.y + 17;
    });
  });
  drawFooter(doc, 1);
}

async function renderUpdatedPages() {
  const doc = new PDFDocument({
    autoFirstPage: false,
    compress: true,
    margin: 0,
    size: [pageWidth, pageHeight],
    info: {
      Title: 'AVENOR Workshop CRM User Guide',
      Author: 'AVENOR',
      Subject: 'CRM user workflows and operating guidance',
    },
  });
  const chunks = [];
  const rendered = new Promise((resolve, reject) => {
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  drawCover(doc);
  guideSections.forEach((section, index) => drawGuidePage(doc, section, index + 2));
  doc.end();
  return rendered;
}

const existingBytes = await readFile(guidePath);
const originalDocument = await PdfLibDocument.load(existingBytes);
if (originalDocument.getPageCount() < 16) {
  throw new Error(`Expected at least 16 original guide pages; found ${originalDocument.getPageCount()}.`);
}

const updatedPagesBytes = await renderUpdatedPages();
const updatedPagesDocument = await PdfLibDocument.load(updatedPagesBytes);
if (updatedPagesDocument.getPageCount() !== 16) {
  throw new Error(`Expected 16 updated guide pages; generated ${updatedPagesDocument.getPageCount()}.`);
}

const mergedDocument = await PdfLibDocument.create();
mergedDocument.setTitle('AVENOR Workshop CRM User Guide');
mergedDocument.setAuthor('AVENOR');
mergedDocument.setSubject('Updated CRM workflows with the original reference pages retained');
const replacementPages = await mergedDocument.copyPages(updatedPagesDocument, updatedPagesDocument.getPageIndices());
replacementPages.forEach((page) => mergedDocument.addPage(page));
const retainedPageIndices = Array.from(
  { length: originalDocument.getPageCount() - 16 },
  (_, index) => index + 16,
);
const retainedPages = await mergedDocument.copyPages(originalDocument, retainedPageIndices);
retainedPages.forEach((page) => mergedDocument.addPage(page));

await writeFile(temporaryGuidePath, await mergedDocument.save());
await rename(temporaryGuidePath, guidePath);
console.log(`Updated pages 1-16; retained pages 17-${mergedDocument.getPageCount()}.`);
