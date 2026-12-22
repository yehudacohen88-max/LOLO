/**
 * Manual operator mark recorder. Marking a settlement paid records an operator
 * action. This object does not call a bank, a wallet, or any other host.
 */
export type OperatorMarkRecord = {
  settlementId: string;
  reference: string | null;
  method: string | null;
};

export type OperatorMarkReceipt = {
  recorded: true;
  movedMoney: false;
  externalCall: false;
};

export type OperatorMarkRecorder = {
  readonly name: "manual";
  readonly movesMoney: false;
  recordOperatorMark(record: OperatorMarkRecord): Promise<OperatorMarkReceipt>;
};

export const manualOperatorMark: OperatorMarkRecorder = {
  name: "manual",
  movesMoney: false,
  async recordOperatorMark() {
    return { recorded: true, movedMoney: false, externalCall: false };
  },
};
