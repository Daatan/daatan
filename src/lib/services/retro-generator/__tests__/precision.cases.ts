/**
 * Questions from the cases recorded in daatan#2237 and #2217. Where the issue quotes the claim
 * only in part, the rest of the sentence is filled in. `flagged` is what the code check returns;
 * `wanted` is how the issue reads the case. Where they differ, code cannot tell.
 */
export const PRECISION_CASES: Array<{ id: string; claim: string; flagged: string[]; wanted: 'keep' | 'drop' }> = [
  // Too fine: a figure the outcome revealed.
  { id: 'signatures_67', claim: 'The opposition will file a formal request with 67 MK signatures to replace Speaker Ohana by {DEADLINE}.', flagged: ['67'], wanted: 'drop' },
  { id: 'signatures_61', claim: 'The opposition will file a request with at least 61 signatures to replace the Speaker by {DEADLINE}.', flagged: ['61'], wanted: 'drop' },
  { id: 'bill_age', claim: 'The Knesset will advance a bill exempting yeshiva students from the draft until age 26 by {DEADLINE}.', flagged: ['26'], wanted: 'drop' },
  { id: 'two_bridges', claim: 'Russia will strike two major bridges in Kyiv by {DEADLINE}.', flagged: ['two'], wanted: 'drop' },
  // Too coarse: it comes true on any repeat. No figure, so code lets these through.
  { id: 'prisoner_swap', claim: 'Russia and Ukraine will agree to a prisoner exchange by {DEADLINE}.', flagged: [], wanted: 'drop' },
  { id: 'witkoff_putin', claim: 'Steve Witkoff will meet Vladimir Putin in Moscow by {DEADLINE}.', flagged: [], wanted: 'drop' },
  // Unstable wording: two runs on one event, neither with a figure.
  { id: 'chip_rule_a', claim: 'The US Commerce Department will issue an interim final rule tightening controls on remote access via overseas data centers by {DEADLINE}.', flagged: [], wanted: 'keep' },
  { id: 'chip_rule_b', claim: 'The US Commerce Department will announce new export licensing requirements for Singapore and Malaysia by {DEADLINE}.', flagged: [], wanted: 'keep' },
  // Good questions.
  { id: 'swap_at_talks', claim: 'Russia and Ukraine will agree to a prisoner exchange at the peace talks in Abu Dhabi by {DEADLINE}.', flagged: [], wanted: 'keep' },
  { id: 'third_carrier', claim: 'A third US aircraft carrier will arrive in the Middle East by {DEADLINE}.', flagged: [], wanted: 'keep' },
  { id: 'the_two_sides', claim: 'The two sides will sign the agreement by {DEADLINE}.', flagged: [], wanted: 'keep' },
  { id: 'h200', claim: 'Nvidia will stop selling H200 chips to China by {DEADLINE}.', flagged: [], wanted: 'keep' },
  { id: 'sp500', claim: 'The S&P 500 will enter a correction by {DEADLINE}.', flagged: [], wanted: 'keep' },
  { id: 'election_2026', claim: 'The governing coalition will lose its majority in the October 27, 2026 election by {DEADLINE}.', flagged: [], wanted: 'keep' },
  // Good, and flagged unless a report from before the event carried the figure.
  { id: 'correction_10', claim: 'The S&P 500 will enter a 10% correction by {DEADLINE}.', flagged: ['10'], wanted: 'keep' },
]
