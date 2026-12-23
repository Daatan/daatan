/**
 * Labelled claims for scripts/eval-temporal-classifier.ts (daatan#2543). All are public forecasts.
 *
 * `moves` answers one question: with no news, should the number move by itself as the deadline gets
 * closer? The daily requote moves only `diffuse` claims that have a direction.
 *
 * Not a blind or random sample. These are claims on which gemini-2.5-flash and gemini-3.8-flash
 * disagreed on 2026-12-22 (daatan#1763), so they are the hard ones: a score here says nothing about
 * the share right on all forecasts. `by` is who labelled the claim; the agent saw both models'
 * answers first, and four of Mark's six follow its suggestion. Prompt v4 was written with these
 * labels known. `direction` follows rule 3 of the prompt, and every model tried so far agrees
 * with it.
 */
export interface TemporalCase {
  moves: boolean
  direction: 'arrival' | 'survival'
  by: 'Mark' | 'agent'
  /** The day the author wrote it; the prompt is given this as today. */
  created: string
  resolveBy: string
  claim: string
}

export const TEMPORAL_CASES: TemporalCase[] = [
  { moves: true, direction: 'survival', by: 'agent', created: '2026-08-22', resolveBy: '2026-12-31', claim: 'Itamar Ben-Gvir will not reserve a spot for Hanoch Milwidsky on the Otzma Yehudit party list for the next general elections in Israel.' },
  { moves: true, direction: 'arrival', by: 'Mark', created: '2026-12-21', resolveBy: '2029-12-31', claim: 'Israel\'s state commission of inquiry into October 7 will find Benjamin Netanyahu negligent or personally responsible for failures before the attack, in a report published by December 31, 2029.' },
  { moves: true, direction: 'survival', by: 'Mark', created: '2026-04-08', resolveBy: '2026-12-31', claim: 'Benjamin Netanyahu will be the Prime Minister of Israel on December 31, 2026.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-02-14', resolveBy: '2026-12-31', claim: 'At least two other major AI developers will publicly publish their prompt injection failure rates by the end of 2026.' },
  { moves: false, direction: 'arrival', by: 'Mark', created: '2026-07-15', resolveBy: '2026-12-31', claim: 'Gadi Eisenkot will be Prime Minister of Israel after the elections held on October 27, 2026, possibly as part of a rotation agreement.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-05-28', resolveBy: '2028-05-28', claim: 'The European Union will admit at least two new member states by May 28, 2028.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-10-09', resolveBy: '2026-12-31', claim: 'Confirmed cases of the plague originating from the Siberian outbreak will be reported in at least three countries outside of Russia, on at least two different continents, by December 31, 2026.' },
  { moves: false, direction: 'arrival', by: 'Mark', created: '2026-08-21', resolveBy: '2027-01-31', claim: 'Naftali Bennett will be sworn in as the next Prime Minister of Israel.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-04-27', resolveBy: '2026-12-31', claim: 'At least three additional US states will pass comprehensive right-to-repair legislation by December 31, 2026.' },
  { moves: false, direction: 'arrival', by: 'agent', created: '2026-11-25', resolveBy: '2027-05-30', claim: 'Deni Avdija will be selected to one of the first two All-NBA teams in the 2026/27 NBA season.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-12-06', resolveBy: '2026-12-31', claim: 'The Joint List will vote in favor of a government led by Gadi Eisenkot in a vote of confidence by December 31, 2026.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-08-22', resolveBy: '2026-08-31', claim: 'The WHO will report that the 2026 Ebola outbreak has spread to a 6th province in the Democratic Republic of Congo by August 31, 2026.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-03-29', resolveBy: '2026-12-31', claim: 'Benjamin Netanyahu will be appointed Prime Minister of Israel following the next general election, by December 31, 2026.' },
  { moves: false, direction: 'arrival', by: 'agent', created: '2026-12-20', resolveBy: '2027-02-15', claim: 'Mashi Kleinstein will be chosen to represent Israel at Eurovision 2027.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-11-22', resolveBy: '2028-12-31', claim: 'Anthropic will lose its position as the best LLM for coding, with at least one other model surpassing it on most major benchmarks by December 31, 2028.' },
  { moves: false, direction: 'arrival', by: 'agent', created: '2026-11-25', resolveBy: '2026-12-11', claim: 'The US federal government will shut down following the expiration of funding on December 11, 2026.' },
  { moves: false, direction: 'arrival', by: 'Mark', created: '2026-07-10', resolveBy: '2026-12-31', claim: 'The first government sworn in after the next Knesset elections will include at least one party from the current opposition and one party from the current coalition.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-11-09', resolveBy: '2028-11-09', claim: 'HUNGRU company will dominate the global culinary market by November 9, 2028.' },
  { moves: false, direction: 'arrival', by: 'agent', created: '2026-10-26', resolveBy: '2026-11-10', claim: 'Benjamin Netanyahu will be the first political leader to be formally tasked with forming a government after the Israeli legislative election on October 27, 2026.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-08-27', resolveBy: '2036-08-27', claim: 'Most children aged 6-18 in all Western countries will be educated through home learning, using artificial intelligence, by August 27, 2036.' },
  { moves: false, direction: 'arrival', by: 'agent', created: '2026-05-20', resolveBy: '2026-12-31', claim: 'Iron Maiden will perform a concert in Romania that is not canceled, by December 31, 2026.' },
  { moves: true, direction: 'arrival', by: 'agent', created: '2026-02-22', resolveBy: '2028-12-31', claim: 'Magnus Carlsen will no longer be the FIDE World No. 1 rated chess player by December 31, 2028.' },
]
