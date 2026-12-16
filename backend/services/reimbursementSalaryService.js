import Transaction from '../models/Transaction.js';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
];

const MONTH_NAME_TO_NUMBER = MONTH_NAMES.reduce((acc, name, index) => {
  acc[name.toLowerCase()] = index + 1;
  return acc;
}, {});

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const roundCurrency = (value) => Math.round((Number(value) || 0) * 100) / 100;

/**
 * Resolve month name, 1-based month number, and year in Asia/Kolkata (IST).
 * @param {Date|string|number} [dateValue]
 * @returns {{ monthName: string, monthNumber: number, year: number }}
 */
export const getIstMonthYear = (dateValue = new Date()) => {
  const parsed = dateValue instanceof Date ? dateValue : new Date(dateValue || Date.now());
  const validDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'numeric'
  }).formatToParts(validDate);

  const yearPart = parts.find((part) => part.type === 'year')?.value;
  const monthPart = parts.find((part) => part.type === 'month')?.value;

  const year = Number(yearPart);
  const monthNumber = Number(monthPart);
  const monthName = MONTH_NAMES[monthNumber - 1];

  return { monthName, monthNumber, year };
};

/**
 * Compute UTC Date bounds corresponding to the full calendar month in Asia/Kolkata (+05:30).
 * @param {string|number} monthName
 * @param {number|string} year
 * @returns {{ startDate: Date, endDate: Date }}
 */
export const getIstMonthDateRange = (monthName, year) => {
  const numericYear = Number(year);
  if (!Number.isInteger(numericYear) || numericYear < 1900) {
    throw new Error(`Invalid year for IST month range: ${year}`);
  }

  let monthNumber = null;
  if (typeof monthName === 'number' || /^\d+$/.test(String(monthName || '').trim())) {
    const parsedMonth = Number(monthName);
    if (parsedMonth >= 1 && parsedMonth <= 12) {
      monthNumber = parsedMonth;
    }
  } else {
    monthNumber = MONTH_NAME_TO_NUMBER[String(monthName || '').trim().toLowerCase()] || null;
  }

  if (!monthNumber) {
    throw new Error(`Invalid monthName for IST month range: ${monthName}`);
  }

  const paddedMonth = String(monthNumber).padStart(2, '0');
  const lastDay = new Date(Date.UTC(numericYear, monthNumber, 0)).getUTCDate();
  const paddedLastDay = String(lastDay).padStart(2, '0');

  const startDate = new Date(`${numericYear}-${paddedMonth}-01T00:00:00.000+05:30`);
  const endDate = new Date(`${numericYear}-${paddedMonth}-${paddedLastDay}T23:59:59.999+05:30`);

  return { startDate, endDate };
};

/**
 * Extract employeeId from transaction remarks formatted like "ZIC010 | Asvini Murugaiyan".
 * @param {string} remarks
 * @returns {string}
 */
export const extractEmployeeIdFromRemarks = (remarks) =>
  String(remarks || '').split('|')[0].trim();

/**
 * Sum all Payroll reimbursement transactions for an employee within a given IST month/year.
 * @param {string} employeeId
 * @param {string|number} monthName
 * @param {number|string} year
 * @returns {Promise<number>}
 */
export const getMonthlyPayrollReimbursementTotal = async (employeeId, monthName, year) => {
  const normalizedEmpId = String(employeeId || '').trim();
  if (!normalizedEmpId) {
    return 0;
  }

  const { startDate, endDate } = getIstMonthDateRange(monthName, year);
  const transactions = await Transaction.find({
    category: 'Reimbursement',
    processing_type: /^payroll$/i,
    date: { $gte: startDate, $lte: endDate },
    remarks: { $regex: new RegExp(`^${escapeRegex(normalizedEmpId)}(\\s*\\||$)`, 'i') }
  })
    .select('amount')
    .lean();

  const sum = transactions.reduce((total, tx) => total + (Number(tx?.amount) || 0), 0);
  return roundCurrency(sum);
};

/**
 * Return a new earnings array with any prior Reimbursement entry stripped and,
 * if totalAmount > 0, a single Reimbursement earning appended.
 * @param {Array<Object>} earnings
 * @param {number} totalAmount
 * @returns {Array<Object>}
 */
export const applyReimbursementToEarningsList = (earnings, totalAmount) => {
  const list = Array.isArray(earnings) ? earnings : [];
  const filtered = list
    .filter((item) => String(item?.type || '').trim().toLowerCase() !== 'reimbursement')
    .map((item) => ({
      type: item.type,
      amount: Number(item.amount) || 0,
      percentage: Number(item.percentage) || 0,
      calculationType: item.calculationType || 'amount'
    }));

  const roundedTotal = roundCurrency(totalAmount);
  if (roundedTotal > 0) {
    filtered.push({
      type: 'Reimbursement',
      amount: roundedTotal,
      percentage: 0,
      calculationType: 'amount'
    });
  }

  return filtered;
};

/**
 * Synchronize the Reimbursement earning on a Salary document for the given IST month/year.
 * Saves the document only if the Reimbursement entry changed so pre-validate hooks recalculate totals.
 * @param {Object} salary
 * @param {string|number} monthName
 * @param {number|string} year
 * @returns {Promise<{ updated: boolean, reimbursementAmount: number }>}
 */
export const syncReimbursementEarningForSalary = async (salary, monthName, year) => {
  if (!salary) {
    return { updated: false, reimbursementAmount: 0 };
  }

  const reimbursementAmount = await getMonthlyPayrollReimbursementTotal(
    salary.employeeId,
    monthName,
    year
  );

  const currentEarnings = Array.isArray(salary.earnings) ? salary.earnings : [];
  const existingReimbursements = currentEarnings.filter(
    (item) => String(item?.type || '').trim().toLowerCase() === 'reimbursement'
  );

  const isAlreadySynced =
    reimbursementAmount <= 0
      ? existingReimbursements.length === 0
      : existingReimbursements.length === 1 &&
        existingReimbursements[0].type === 'Reimbursement' &&
        roundCurrency(existingReimbursements[0].amount) === reimbursementAmount &&
        (existingReimbursements[0].calculationType || 'amount') === 'amount' &&
        (Number(existingReimbursements[0].percentage) || 0) === 0;

  if (isAlreadySynced) {
    return { updated: false, reimbursementAmount };
  }

  salary.earnings = applyReimbursementToEarningsList(currentEarnings, reimbursementAmount);
  await salary.save();

  return { updated: true, reimbursementAmount };
};
