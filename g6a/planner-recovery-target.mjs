export const plannerRecoveryTarget=Object.freeze({
  dbPath:'<unconfigured>/state.sqlite',
  run:'orch-00000000-0000-4000-8000-000000000113',
  project:'00000000-0000-4000-8000-000000000114',
  attempt:'00000000-0000-4000-8000-000000000115',
  approval:'f2173b27854c5b494a05883a1b2580bd307b7e6b42f64f4cee7fc9f8243d70eb',
  contractDigest:'e23544c0f5b7000b2fd6bd52a0bc0849501dd8c794206c42c4fca1a1f457fa1b',
});
export const plannerRecoveryGuardPins=Object.freeze({
  r22_hold_active:'e1f4ffb6882e3cb0e9cda45c85dec71a3e3b1570ba6cbb5557df946811ee494a',
  r22_dialog_slot:'f3e56b9df84149fe80a371c7dfcdb54550ad53eaf6dd93f35eb93486f1b3cf07',
  r22_no_transfer:'34d2df4806f2aed601583c1deb5a93f5883bcc872507ad11204150f4376ab193',
});
export const plannerRecoveryOriginalHoldSql="CREATE TRIGGER r22_hold_active BEFORE DELETE ON slot WHEN EXISTS(SELECT 1 FROM attempts t WHERE t.a=OLD.a AND t.a<> (SELECT attempt FROM localRelease WHERE json_extract(record,'$.revision')='G7-R2.2/separate') AND t.state NOT IN ('verified','rejected')) BEGIN SELECT RAISE(ABORT,'local execution not closed'); END";
