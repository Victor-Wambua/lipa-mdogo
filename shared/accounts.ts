/** The chart of accounts: a handful, because the journal only has to explain instalment sales. */
export const ACCOUNTS = {
  cash: '1000',
  receivable: '1100',
  defaulted: '1150',
  credits: '2100',
  sales: '4000',
  planFees: '4100',
  lateFees: '4200',
  waivers: '4900',
} as const;

export type AccountId = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

export const ACCOUNT_NAME: Record<AccountId, string> = {
  '1000': 'Cash and M-Pesa received',
  '1100': 'Instalments receivable',
  '1150': 'Defaulted balances (still owed)',
  '2100': 'Customer credits held',
  '4000': 'Sales (cash price)',
  '4100': 'Plan fee income',
  '4200': 'Late fee income',
  '4900': 'Fees waived',
};

/** Normal balance side: assets and the waivers contra account are debit accounts; liabilities and income are credit accounts. */
export const DEBIT_NORMAL: ReadonlySet<AccountId> = new Set<AccountId>([
  ACCOUNTS.cash,
  ACCOUNTS.receivable,
  ACCOUNTS.defaulted,
  ACCOUNTS.waivers,
]);
