import cron from 'node-cron';
import Salary from '../models/Salary.js';
import Payslip from '../models/Payslip.js';
import { sendPayslipEmail } from './emailService.js';
import axios from 'axios';
import {
  applyReimbursementToEarningsList,
  getIstMonthYear,
  getMonthlyPayrollReimbursementTotal,
  syncReimbursementEarningForSalary
} from './reimbursementSalaryService.js';

const HR_API = process.env.HR_API_URL || 'https://hr.zynith-it.com';

const monthMap = {
  January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
  July: 7, August: 8, September: 9, October: 10, November: 11, December: 12
};

// In-memory cache of HR payroll cycle metadata keyed by "YYYY-MM"
const hrCycleCache = new Map();

const getTodayIstDateString = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);

const cacheHrCycleMetadata = (cycle) => {
  if (!cycle || typeof cycle !== 'object') return;
  const refDate = cycle.period_end_date || cycle.period_start_date || cycle.payroll_run_date;
  if (!refDate) return;
  const parsed = new Date(refDate);
  if (Number.isNaN(parsed.getTime())) return;
  const key = `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}`;
  hrCycleCache.set(key, cycle);
};

export const resolveHrPayrollRunDate = async (targetMonth, targetYear) => {
  const { resolvedMonthIndex, resolvedYear, monthName, shortMonthName } = resolveTargetPeriod(
    targetMonth,
    targetYear
  );
  const cacheKey = `${resolvedYear}-${String(resolvedMonthIndex + 1).padStart(2, '0')}`;
  const cached = hrCycleCache.get(cacheKey);
  if (cached?.payroll_run_date) {
    return String(cached.payroll_run_date).slice(0, 10);
  }

  try {
    const headers = process.env.HR_API_TOKEN
      ? { Authorization: `Bearer ${process.env.HR_API_TOKEN}` }
      : {};

    const configuredCycleId = process.env.HR_PAYROLL_CYCLE_ID
      ? String(process.env.HR_PAYROLL_CYCLE_ID).trim()
      : '';

    if (configuredCycleId) {
      const cycleResp = await axios.get(
        `${HR_API}/payroll-cycles/${encodeURIComponent(configuredCycleId)}/employees`,
        { params: { page: 1, per_page: 1 }, headers, timeout: 5000 }
      );
      const cycle = cycleResp.data?.payroll_cycle;
      if (cycle) {
        cacheHrCycleMetadata(cycle);
        if (cycle.payroll_run_date) {
          return String(cycle.payroll_run_date).slice(0, 10);
        }
      }
    }

    const response = await axios.get(`${HR_API}/payroll-cycles`, {
      headers,
      timeout: 5000
    });
    const data = response.data;
    const cycles = Array.isArray(data)
      ? data
      : Array.isArray(data?.payroll_cycles)
        ? data.payroll_cycles
        : Array.isArray(data?.cycles)
          ? data.cycles
          : Array.isArray(data?.data)
            ? data.data
            : [];

    const matchedCycle = cycles.find((cycle) =>
      doesCycleMatchTargetPeriod(cycle, resolvedMonthIndex, resolvedYear, monthName, shortMonthName)
    );
    if (matchedCycle) {
      cacheHrCycleMetadata(matchedCycle);
      if (matchedCycle.payroll_run_date) {
        return String(matchedCycle.payroll_run_date).slice(0, 10);
      }
    }
  } catch {
    // Graceful fallback to month-end schedule when HR cycle list is unavailable
  }

  return null;
};
/**
 * Start the cron job for processing hike status updates
 * Runs once daily at 01:00 AM (Asia/Kolkata)
 * @returns {void}
 */
export const startHikeCronJob = () => {
  cron.schedule('0 1 * * *', async () => {
    try {
      console.log('🔄 Checking for salary hike status updates...');
      
      const result = await Salary.processHikeStatusUpdates();
      
      if (result.activated > 0 || result.disabled > 0) {
        console.log(`✅ Hike status update completed: ${result.activated} salary records activated, ${result.disabled} salary records disabled`);
      } else {
        console.log('✅ No hike status updates needed');
      }
    } catch (error) {
      console.error('❌ Error processing hike status updates:', error);
    }
  }, {
    timezone: 'Asia/Kolkata'
  });

  console.log('✅ Hike status cron job scheduled (Daily at 01:00 AM, Asia/Kolkata)');
};

/**
 * Synchronize all active salaries to the current calendar month and year.
 * Ensures active records reflect the current month with status 'pending' until month-end payslip generation.
 * @returns {Promise<{updated: number, currentMonth: string, currentYear: number}>}
 */
export const syncSalaryMonthToCurrent = async () => {
  try {
    const { monthName: currentMonthName, year: currentYear } = getIstMonthYear(new Date());

    console.log(`📅 Checking/syncing active salary records to current month: ${currentMonthName} ${currentYear}...`);

    // Update all active salaries to current month and year, and reset status to 'pending'
    const result = await Salary.updateMany(
      {
        activeStatus: 'enabled',
        $or: [
          { month: { $ne: currentMonthName } },
          { year: { $ne: currentYear } },
          { status: { $ne: 'pending' } }
        ]
      },
      {
        $set: {
          month: currentMonthName,
          year: currentYear,
          status: 'pending'
        }
      }
    );

    // Strip any prior month's Reimbursement entry and re-sync from current month Payroll transactions
    const enabledSalaries = await Salary.find({ activeStatus: 'enabled' });
    let reimbursementUpdatedCount = 0;
    for (const salary of enabledSalaries) {
      const syncResult = await syncReimbursementEarningForSalary(
        salary,
        currentMonthName,
        currentYear
      );
      if (syncResult.updated) {
        reimbursementUpdatedCount += 1;
      }
    }

    if (result.modifiedCount > 0) {
      console.log(`✅ Synced ${result.modifiedCount} active salary records to "${currentMonthName} ${currentYear}" (status: pending)`);
    } else {
      console.log(`✅ All active salary records are already up to date for "${currentMonthName} ${currentYear}" (status: pending)`);
    }

    if (reimbursementUpdatedCount > 0) {
      console.log(`✅ Synced monthly Payroll reimbursement earnings on ${reimbursementUpdatedCount} active salary record(s)`);
    }

    return {
      updated: result.modifiedCount,
      reimbursementUpdated: reimbursementUpdatedCount,
      currentMonth: currentMonthName,
      currentYear
    };
  } catch (error) {
    console.error('❌ Error syncing salary month to current:', error);
    throw error;
  }
};

/**
 * Start the cron job for updating salary month on the 1st of every month
 * Updates salary records to show the new active month and resets status to 'pending'
 * @returns {void}
 */
export const startSalaryMonthUpdateJob = () => {
  // Run at 00:05 AM on the 1st of every month
  cron.schedule('5 0 1 * *', async () => {
    try {
      console.log('📅 Running 1st of the month salary update...');
      await syncSalaryMonthToCurrent();
    } catch (error) {
      console.error('❌ Error updating salary month:', error);
    }
  }, {
    timezone: 'Asia/Kolkata'
  });

  console.log('✅ Salary month update cron job scheduled (1st of each month at 00:05 AM, Asia/Kolkata)');
};
// const TESTING_MODE = true; // set to false before going live

export const generatePayslipForSalary = async (salaryId, options = {}) => {
  const { force = false, targetMonth = null, targetYear = null, payrollRunDate: providedRunDate = null } = options;
  const salary = await Salary.findById(salaryId);
  if (!salary) {
    return { success: false, message: 'Salary record not found' };
  }
  if (salary.activeStatus !== 'enabled') {
    return { success: false, message: 'Payslip cannot be generated for disabled salary records' };
  }

  const finalMonth = targetMonth || salary.month;
  const finalYear = targetYear ? Number(targetYear) : salary.year;

  // 🛡️ Month validation guard
  const monthIndex = monthMap[finalMonth] ? monthMap[finalMonth] - 1 : null;
  if (monthIndex === null) {
    return { success: false, message: `Unrecognized month format: ${finalMonth}` };
  }
  const now = new Date();
  const currentMonthIndex = now.getMonth();
  const currentYear = now.getFullYear();

  // 1. Block future months
  const isFutureMonth =
    finalYear > currentYear ||
    (finalYear === currentYear && monthIndex > currentMonthIndex);
  if (isFutureMonth) {
    return {
      success: false,
      message: `Cannot generate payslip for ${finalMonth} ${finalYear} — that period hasn't started yet`
    };
  }

  // 2. Block current ongoing month until HR payroll_run_date (or last day of month fallback) unless forced
  const isCurrentMonth = (finalYear === currentYear && monthIndex === currentMonthIndex);
  if (isCurrentMonth && !force) {
    const todayIst = getTodayIstDateString(now);
    const hrRunDate = providedRunDate || await resolveHrPayrollRunDate(finalMonth, finalYear);

    if (hrRunDate) {
      if (todayIst < hrRunDate) {
        return {
          success: false,
          message: `Cannot generate payslip for current month (${finalMonth} ${finalYear}) before HR payroll run date (${hrRunDate}).`
        };
      }
    } else {
      const lastDayOfMonth = new Date(currentYear, currentMonthIndex + 1, 0).getDate();
      const isLastDay = (now.getDate() === lastDayOfMonth);
      if (!isLastDay) {
        return {
          success: false,
          message: `Cannot generate payslip for current month (${finalMonth} ${finalYear}) before month-end. Scheduled for the last day of the month (${finalMonth} ${lastDayOfMonth}).`
        };
      }
    }
  }

  const existingPayslip = await Payslip.findOne({
    employeeId: salary.employeeId,
    month: finalMonth,
    year: finalYear
  });

  if (existingPayslip) {
    return { success: false, message: `Payslip already generated for ${finalMonth} ${finalYear}` };
  }

  // Fetch payroll data from HR (graceful fallback)
  let hrData = null;
  try {
    const numericMonth = monthMap[finalMonth] || finalMonth;
    const hrHeaders = process.env.HR_API_TOKEN ? { Authorization: `Bearer ${process.env.HR_API_TOKEN}` } : {};
    const hrResponse = await axios.get(
      `${HR_API}/api/payroll/payroll-data/${salary.employeeId}`,
      { params: { year: finalYear, month: numericMonth }, headers: hrHeaders, timeout: 5000 }
    );
    hrData = hrResponse.data;
  } catch (err) {
    console.warn(`⚠️ HR data fetch skipped for ${salary.employeeId} (${err.response?.data?.error || err.message}). Using salary record values.`);
  }

  // Update salary with leave/LOP data from HR if available and matching current period
  // Do not overwrite lopDays/paidDays if HR payroll-cycle LOP has already been synced for this period
  const periodCacheKey = `${finalYear}-${String(monthIndex + 1).padStart(2, '0')}`;
  const hasCycleLopSynced = Boolean(providedRunDate || hrCycleCache.has(periodCacheKey));

  if (hrData && finalMonth === salary.month && Number(finalYear) === Number(salary.year)) {
    salary.casualLeaveTaken = Number(hrData.casualLeaveTaken) || 0;
    salary.casualLeaveRemaining = Number(hrData.casualLeaveRemaining) || 0;
    salary.sickLeaveTaken = Number(hrData.sickLeaveTaken) || 0;
    salary.sickLeaveRemaining = Number(hrData.sickLeaveRemaining) || 0;
    if (!hasCycleLopSynced) {
      salary.lopDays = Number(hrData.lopDays) || 0;
      salary.paidDays = Number(hrData.paidDays) || 0;
    }
    await salary.save();
  }

  const isSameSalaryPeriod = finalMonth === salary.month && Number(finalYear) === Number(salary.year);
  const reimbursementTotal = await getMonthlyPayrollReimbursementTotal(
    salary.employeeId,
    finalMonth,
    finalYear
  );

  let payslipEarnings = salary.earnings;
  let payslipGrossEarnings = salary.grossEarnings;
  let payslipNetPay = salary.netPay;

  if (isSameSalaryPeriod) {
    await syncReimbursementEarningForSalary(salary, finalMonth, finalYear);
    payslipEarnings = salary.earnings;
    payslipGrossEarnings = salary.grossEarnings;
    payslipNetPay = salary.netPay;
  } else {
    payslipEarnings = applyReimbursementToEarningsList(salary.earnings, reimbursementTotal);
    payslipGrossEarnings = Math.round(
      payslipEarnings.reduce((sum, earning) => sum + (Number(earning.amount) || 0), 0)
    );
    payslipNetPay = Math.round(payslipGrossEarnings - (Number(salary.totalDeductions) || 0));
  }

  // Create the payslip record
  const payslip = new Payslip({
    salaryId: salary._id,
    employeeId: salary.employeeId,
    name: salary.name,
    email: salary.email,
    designation: salary.designation,
    panNo: salary.panNo,
    month: finalMonth,
    year: finalYear,
    payDate: new Date().toISOString().split('T')[0],
    basicSalary: salary.basicSalary,
    grossEarnings: payslipGrossEarnings,
    totalDeductions: salary.totalDeductions,
    netPay: payslipNetPay,
    paidDays: salary.paidDays ?? 30,
    lopDays: salary.lopDays || 0,
    casualLeaveTaken: salary.casualLeaveTaken || 0,
    casualLeaveRemaining: salary.casualLeaveRemaining || 0,
    sickLeaveTaken: salary.sickLeaveTaken || 0,
    sickLeaveRemaining: salary.sickLeaveRemaining || 0,
    earnings: payslipEarnings,
    deductions: salary.deductions
  });
  await payslip.save();

  // Mark salary as paid if generating for current record's period
  if (finalMonth === salary.month && finalYear === salary.year) {
    salary.status = 'paid';
    await salary.save();
  }

  // Send email
  const emailResult = await sendPayslipEmail(payslip);

  return {
    success: true,
    message: 'Payslip generated successfully',
    payslip,
    emailSent: emailResult.success
  };
};

/**
 * Auto-generate payslips for all active salary records that don't already have one.
 * Runs daily at 23:00 IST (11:00 PM) and executes when today matches or passes HR's
 * `payroll_run_date` for the current cycle (falling back to the last day of the month).
 */
export const startAutoPayslipGenerationJob = () => {
  cron.schedule('0 23 * * *', async () => {
    try {
      const now = new Date();
      const todayIst = getTodayIstDateString(now);
      const currentYear = now.getFullYear();
      const currentMonthIndex = now.getMonth();
      const lastDayOfMonth = new Date(currentYear, currentMonthIndex + 1, 0).getDate();

      const syncResult = await autoSyncCurrentHrCycleLop();
      const hrRunDate =
        (syncResult?.payroll_cycle?.payroll_run_date
          ? String(syncResult.payroll_cycle.payroll_run_date).slice(0, 10)
          : null) || (await resolveHrPayrollRunDate(currentMonthIndex + 1, currentYear));

      if (hrRunDate) {
        if (todayIst < hrRunDate) {
          return;
        }
        console.log(`📄 Starting auto payslip generation per HR payroll_run_date (${hrRunDate}, today: ${todayIst})...`);
      } else {
        if (now.getDate() !== lastDayOfMonth) {
          return;
        }
        console.log(`📄 Starting month-end auto payslip generation (${now.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })})...`);
      }

      const activeSalaries = await Salary.find({ activeStatus: 'enabled' });
      let generated = 0;
      let skipped = 0;

      for (const salary of activeSalaries) {
        const result = await generatePayslipForSalary(salary._id, { payrollRunDate: hrRunDate });
        if (result.success) {
          generated++;
          console.log(`✅ Payslip auto-generated for ${salary.employeeId}`);
        } else {
          skipped++;
        }
      }

      console.log(`📊 Auto payslip generation done: ${generated} generated, ${skipped} skipped`);
    } catch (error) {
      console.error('❌ Error in auto payslip generation job:', error);
    }
  }, {
    timezone: 'Asia/Kolkata'
  });

  console.log('✅ Auto payslip generation cron job scheduled (Daily check at 23:00 IST per HR payroll_run_date, Asia/Kolkata)');
};

/**
 * Daily safety-net job: checks all enabled salary records and
 * regenerates any missing payslip for completed months.
 * Runs once a day at 2:00 AM IST.
 * @returns {void}
 */
export const startMissingPayslipRecoveryJob = () => {
  cron.schedule('0 2 * * *', async () => {
    try {
      console.log('🔍 Checking for missing payslips for completed months...');

      const activeSalaries = await Salary.find({ activeStatus: 'enabled' });
      let restored = 0;
      let skipped = 0;

      for (const salary of activeSalaries) {
        const result = await generatePayslipForSalary(salary._id);
        if (result.success) {
          restored++;
          console.log(`✅ Restored missing payslip for ${salary.employeeId} (${salary.month} ${salary.year})`);
        } else {
          skipped++;
        }
      }

      if (restored > 0) {
        console.log(`📊 Missing payslip recovery check complete: ${restored} restored`);
      }
    } catch (error) {
      console.error('❌ Error in missing payslip recovery job:', error);
    }
  }, {
    timezone: 'Asia/Kolkata'
  });

  console.log('✅ Missing payslip recovery cron job scheduled (Daily at 02:00 AM, Asia/Kolkata)');
};

/**
 * Fetch all employees' LOP data for a finalized HR payroll cycle across all pages.
 * @param {number|string} cycleId
 * @returns {Promise<{payroll_cycle: object|null, lopByEmployeeCode: Record<string, number>}>}
 */
export const fetchHrPayrollCycleEmployees = async (cycleId) => {
  if (cycleId === undefined || cycleId === null || String(cycleId).trim() === '') {
    throw new Error('cycleId is required to fetch HR payroll cycle employees');
  }

  const headers = process.env.HR_API_TOKEN
    ? { Authorization: `Bearer ${process.env.HR_API_TOKEN}` }
    : {};

  const cyclesBasePath = (process.env.HR_PAYROLL_CYCLES_PATH || '/payroll-cycles').replace(/\/+$/, '');
  const lopByEmployeeCode = {};
  let payrollCycle = null;
  let page = 1;

  while (true) {
    const requestUrl = `${HR_API}${cyclesBasePath}/${encodeURIComponent(cycleId)}/employees`;
    const response = await axios.get(
      requestUrl,
      {
        params: { page, per_page: 100 },
        headers,
        timeout: 15000
      }
    );

    const data = response.data;
    if (!data || typeof data !== 'object' || !Array.isArray(data.employees)) {
      throw new Error(
        `Unexpected non-JSON or invalid response from HR endpoint (${requestUrl}). Check HR_API_URL / HR_PAYROLL_CYCLES_PATH.`
      );
    }
    if (data.success === false) {
      throw new Error(data.message || data.error || `Failed to fetch HR payroll cycle ${cycleId}`);
    }

    if (data.payroll_cycle && !payrollCycle) {
      payrollCycle = data.payroll_cycle;
    }

    const employees = Array.isArray(data.employees) ? data.employees : [];
    for (const emp of employees) {
      if (emp && emp.employee_code) {
        lopByEmployeeCode[emp.employee_code] = Number(emp.total_lop_days) || 0;
      }
    }

    const pagination = data.pagination;
    if (pagination?.has_next) {
      const nextPage = pagination.next_page ?? page + 1;
      if (nextPage <= page) {
        break;
      }
      page = nextPage;
    } else {
      break;
    }
  }

  return {
    payroll_cycle: payrollCycle,
    lopByEmployeeCode
  };
};

/**
 * Apply LOP days from an HR payroll cycle map to active enabled Salary records,
 * recalculate salary amounts via Salary pre-validate hook, and optionally generate payslips.
 * @param {{payroll_cycle?: object|null, lopByEmployeeCode: Record<string, number>}} data
 * @param {{generatePayslips?: boolean, force?: boolean}} [options]
 * @returns {Promise<{payroll_cycle: object|null, totalFetched: number, updatedCount: number, updatedEmployees: Array<{employeeId: string, lopDays: number, paidDays: number, netPay: number}>, skippedEmployees: string[], payslipsGenerated: number, payslipErrors: Array<{employeeId: string, salaryId: any, message: string}>}>}
 */
export const applyHrCycleLopRecords = async ({ payroll_cycle = null, lopByEmployeeCode = {} } = {}, options = {}) => {
  cacheHrCycleMetadata(payroll_cycle);
  const { generatePayslips = false, force = false } = options;
  const activeSalaries = await Salary.find({ activeStatus: 'enabled' });

  let updatedCount = 0;
  const updatedEmployees = [];
  const skippedEmployees = [];
  let payslipsGenerated = 0;
  const payslipErrors = [];

  for (const salary of activeSalaries) {
    if (!Object.prototype.hasOwnProperty.call(lopByEmployeeCode, salary.employeeId)) {
      skippedEmployees.push(salary.employeeId);
      continue;
    }

    const lopDays = Number(lopByEmployeeCode[salary.employeeId]) || 0;
    salary.lopDays = lopDays;
    salary.paidDays = Math.max(0, 30 - lopDays);
    await salary.save();
    updatedCount++;
    updatedEmployees.push({
      employeeId: salary.employeeId,
      lopDays: salary.lopDays,
      paidDays: salary.paidDays,
      netPay: salary.netPay
    });

    if (generatePayslips === true) {
      try {
        const payslipResult = await generatePayslipForSalary(salary._id, {
          force: Boolean(force)
        });
        if (payslipResult.success) {
          payslipsGenerated++;
        } else {
          payslipErrors.push({
            employeeId: salary.employeeId,
            salaryId: salary._id,
            message: payslipResult.message || 'Failed to generate payslip'
          });
        }
      } catch (err) {
        payslipErrors.push({
          employeeId: salary.employeeId,
          salaryId: salary._id,
          message: err.message || 'Unexpected error generating payslip'
        });
      }
    }
  }

  return {
    payroll_cycle,
    totalFetched: Object.keys(lopByEmployeeCode).length,
    updatedCount,
    updatedEmployees,
    skippedEmployees,
    payslipsGenerated,
    payslipErrors
  };
};

/**
 * Sync finalized HR payroll cycle LOP days into active enabled Salary records,
 * recalculate salary amounts via Salary pre-validate hook, and optionally generate payslips.
 * @param {number|string} cycleId
 * @param {{generatePayslips?: boolean, force?: boolean}} [options]
 * @returns {Promise<{payroll_cycle: object|null, totalFetched: number, updatedCount: number, updatedEmployees: Array<{employeeId: string, lopDays: number, paidDays: number, netPay: number}>, skippedEmployees: string[], payslipsGenerated: number, payslipErrors: Array<{employeeId: string, salaryId: any, message: string}>}>}
 */
export const syncHrCycleLopToSalaries = async (cycleId, options = {}) => {
  const { payroll_cycle, lopByEmployeeCode } = await fetchHrPayrollCycleEmployees(cycleId);
  return applyHrCycleLopRecords({ payroll_cycle, lopByEmployeeCode }, options);
};

/**
 * Process an incoming HR payroll cycle LOP webhook payload.
 * Supports either a direct push payload containing `employees: [{ employee_code, total_lop_days }]`
 * or a trigger payload containing `cycle_id` / `cycleId` / `hr_cycle_id`.
 * @param {object} payload
 * @param {{generatePayslips?: boolean, force?: boolean}} [options]
 * @returns {Promise<{payroll_cycle: object|null, totalFetched: number, updatedCount: number, updatedEmployees: Array<{employeeId: string, lopDays: number, paidDays: number, netPay: number}>, skippedEmployees: string[], payslipsGenerated: number, payslipErrors: Array<{employeeId: string, salaryId: any, message: string}>}>}
 */
export const receiveHrCycleLopPayload = async (payload, options = {}) => {
  if (!payload || typeof payload !== 'object') {
    const err = new Error('Payload must be a JSON object with employees array or cycle_id / cycleId / hr_cycle_id');
    err.statusCode = 400;
    throw err;
  }

  if (Array.isArray(payload.employees)) {
    const lopByEmployeeCode = {};
    for (const emp of payload.employees) {
      if (emp && emp.employee_code) {
        lopByEmployeeCode[emp.employee_code] = Number(emp.total_lop_days) || 0;
      }
    }

    return applyHrCycleLopRecords(
      {
        payroll_cycle: payload.payroll_cycle ?? null,
        lopByEmployeeCode
      },
      options
    );
  }

  const cycleId = payload.cycle_id ?? payload.cycleId ?? payload.hr_cycle_id;
  if (cycleId === undefined || cycleId === null || String(cycleId).trim() === '') {
    const err = new Error('Either employees array or cycle_id / cycleId / hr_cycle_id is required');
    err.statusCode = 400;
    throw err;
  }

  return syncHrCycleLopToSalaries(cycleId, options);
};

const monthNames = Object.keys(monthMap);

const resolveTargetPeriod = (targetMonth, targetYear) => {
  const now = new Date();
  const resolvedYear = targetYear ? Number(targetYear) : now.getFullYear();
  let resolvedMonthIndex = now.getMonth();

  if (typeof targetMonth === 'number' && targetMonth >= 1 && targetMonth <= 12) {
    resolvedMonthIndex = targetMonth - 1;
  } else if (typeof targetMonth === 'string' && targetMonth.trim() !== '') {
    const trimmed = targetMonth.trim();
    const numeric = Number(trimmed);
    if (!Number.isNaN(numeric) && numeric >= 1 && numeric <= 12) {
      resolvedMonthIndex = numeric - 1;
    } else {
      const matchedEntry = Object.entries(monthMap).find(
        ([name]) => name.toLowerCase() === trimmed.toLowerCase()
      );
      if (matchedEntry) {
        resolvedMonthIndex = matchedEntry[1] - 1;
      }
    }
  }

  const monthName = monthNames[resolvedMonthIndex] || now.toLocaleString('en-US', { month: 'long' });
  const shortMonthName = monthName.slice(0, 3);

  return {
    resolvedMonthIndex,
    resolvedYear,
    monthName,
    shortMonthName
  };
};

const doesDateMatchPeriod = (dateValue, resolvedMonthIndex, resolvedYear) => {
  if (!dateValue) return false;
  const parsed = new Date(dateValue);
  if (Number.isNaN(parsed.getTime())) return false;

  return (
    (parsed.getUTCFullYear() === resolvedYear && parsed.getUTCMonth() === resolvedMonthIndex) ||
    (parsed.getFullYear() === resolvedYear && parsed.getMonth() === resolvedMonthIndex)
  );
};

const doesCycleMatchTargetPeriod = (cycle, resolvedMonthIndex, resolvedYear, monthName, shortMonthName) => {
  if (!cycle || typeof cycle !== 'object') return false;

  if (
    doesDateMatchPeriod(cycle.period_end_date, resolvedMonthIndex, resolvedYear) ||
    doesDateMatchPeriod(cycle.period_start_date, resolvedMonthIndex, resolvedYear)
  ) {
    return true;
  }

  if (typeof cycle.cycle_name === 'string' && cycle.cycle_name.trim() !== '') {
    const lowerName = cycle.cycle_name.toLowerCase();
    const hasYear = lowerName.includes(String(resolvedYear));
    const hasMonth =
      lowerName.includes(monthName.toLowerCase()) ||
      lowerName.includes(shortMonthName.toLowerCase()) ||
      lowerName.includes(`${resolvedYear}-${String(resolvedMonthIndex + 1).padStart(2, '0')}`);

    if (hasYear && hasMonth) {
      return true;
    }
  }

  return false;
};

/**
 * Automatically discover and sync finalized HR payroll cycle LOP data for the target month/year.
 * Checks `process.env.HR_PAYROLL_CYCLE_ID` first; otherwise queries `GET ${HR_API}/payroll-cycles`.
 * Always fails gracefully so startup and payslip generation are never blocked.
 * @param {string|number|null} [targetMonth]
 * @param {number|string|null} [targetYear]
 * @returns {Promise<{synced: boolean, cycleId?: string|number, updatedCount?: number, reason?: string, error?: string}>}
 */
export const autoSyncCurrentHrCycleLop = async (targetMonth = null, targetYear = null) => {
  try {
    const { resolvedMonthIndex, resolvedYear, monthName, shortMonthName } = resolveTargetPeriod(
      targetMonth,
      targetYear
    );

    let cycleId = process.env.HR_PAYROLL_CYCLE_ID
      ? String(process.env.HR_PAYROLL_CYCLE_ID).trim()
      : '';

    if (!cycleId) {
      const headers = process.env.HR_API_TOKEN
        ? { Authorization: `Bearer ${process.env.HR_API_TOKEN}` }
        : {};

      const response = await axios.get(`${HR_API}/payroll-cycles`, {
        headers,
        timeout: 5000
      });

      const data = response.data;
      const cycles = Array.isArray(data)
        ? data
        : Array.isArray(data?.payroll_cycles)
          ? data.payroll_cycles
          : Array.isArray(data?.cycles)
            ? data.cycles
            : Array.isArray(data?.data)
              ? data.data
              : [];

      const finalizedCycle = cycles.find(
        (cycle) =>
          String(cycle?.status || '').trim().toLowerCase() === 'finalized' &&
          doesCycleMatchTargetPeriod(cycle, resolvedMonthIndex, resolvedYear, monthName, shortMonthName)
      );

      if (finalizedCycle) {
        const resolvedId = finalizedCycle.id ?? finalizedCycle.cycle_id ?? finalizedCycle._id;
        if (resolvedId !== undefined && resolvedId !== null && String(resolvedId).trim() !== '') {
          cycleId = String(resolvedId).trim();
        }
      }
    }

    if (!cycleId) {
      console.warn(`⚠️ Auto HR LOP sync skipped: no finalized HR payroll cycle found for ${monthName} ${resolvedYear}.`);
      return {
        synced: false,
        reason: `No finalized HR payroll cycle found for ${monthName} ${resolvedYear}`
      };
    }

    const result = await syncHrCycleLopToSalaries(cycleId);
    console.log(
      `✅ Auto HR LOP sync completed for cycle ${cycleId} (${monthName} ${resolvedYear}): ${result.updatedCount} salary records updated.`
    );
    return {
      synced: true,
      cycleId,
      ...result
    };
  } catch (error) {
    console.warn(
      `⚠️ Auto HR LOP sync failed gracefully (${error.response?.data?.message || error.response?.data?.error || error.message}).`
    );
    return {
      synced: false,
      error: error.message
    };
  }
};

/**
 * Auto-sync finalized HR payroll cycle LOP data into active enabled Salary records.
 * Runs daily at 22:45 IST (Asia/Kolkata) before month-end payslip generation.
 * @returns {void}
 */
export const startAutoHrLopSyncJob = () => {
  cron.schedule('45 22 * * *', async () => {
    try {
      console.log('🔄 Running daily auto HR LOP sync...');
      await autoSyncCurrentHrCycleLop();
    } catch (error) {
      console.warn('⚠️ Error in auto HR LOP sync job:', error.message);
    }
  }, {
    timezone: 'Asia/Kolkata'
  });

  console.log('✅ Auto HR LOP sync cron job scheduled (Daily at 22:45 IST, Asia/Kolkata)');
};