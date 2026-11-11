// Wraps ts-fsrs. Given a concept's rating history, returns its card state. Pure.
import { fsrs, generatorParameters, createEmptyCard, State } from './vendor/ts-fsrs.mjs';

const STATE_NAMES = { [State.New]: 'new', [State.Learning]: 'learning', [State.Review]: 'review', [State.Relearning]: 'relearning' };

export function makeScheduler(config) {
  const f = fsrs(generatorParameters({
    request_retention: config.fsrs?.request_retention ?? 0.9,
    maximum_interval: config.fsrs?.maximum_interval ?? 365,
    enable_fuzz: false,        // deterministic: replaying the same log gives the same schedule
    enable_short_term: false,  // concepts are scheduled in days, not minutes
  }));

  /** history: [{ ts, rating }] in time order. Returns a ts-fsrs card, or null if never rated. */
  function cardFromHistory(history) {
    if (history.length === 0) return null;
    let card = createEmptyCard(new Date(history[0].ts));
    for (const h of history) {
      const when = new Date(h.ts);
      if (card.last_review && when < card.last_review) continue; // out-of-order guard
      card = f.next(card, when, h.rating).card;
    }
    return card;
  }

  function recall(card, now) {
    if (!card) return null;
    return f.get_retrievability(card, now, false);
  }

  return { cardFromHistory, recall };
}

export function stateName(card) {
  return card ? STATE_NAMES[card.state] : 'new';
}
