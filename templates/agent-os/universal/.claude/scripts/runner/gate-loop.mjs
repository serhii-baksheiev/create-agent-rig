/**
 * After a held gate round: one fix session, then a round on the new head, until
 * a round answers otherwise or the last allowed round is spent.
 */
import { MAX_PROMPT_BYTES } from './claude-dispatch.mjs';

/** `round` is fixable only when it is a well-formed `{number, max}` with room left. */
const isFixableRound = (round) =>
  round !== null &&
  typeof round === 'object' &&
  Number.isInteger(round.number) &&
  round.number > 0 &&
  Number.isInteger(round.max) &&
  round.number < round.max;

/** A completed fix changed the head only when `verifiedHead` is a new, non-empty value. */
const fixHadEffect = (priorHead, verifiedHead) =>
  typeof verifiedHead === 'string' && verifiedHead !== '' && verifiedHead !== priorHead;

export const gateLoop = async (ctx, ports) => {
  let head = ctx.head;
  let fixNumber = 0;
  let lastFixResult;

  try {
    for (;;) {
      const { stop, answer } = await ports.runRound({ head });
      if (stop === true) return { stop: true, result: lastFixResult };

      const { reason, blockers, round } = answer;
      if (answer.result === 'ship') return { stop: false, result: lastFixResult, answer, head };
      if (reason !== 'reviewer-hold' || !isFixableRound(round)) return { stop: false, result: lastFixResult };

      if (!(await ports.mayContinue())) return { stop: true, result: lastFixResult };

      const prompt = await ports.buildFixPrompt(blockers);
      if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) {
        await ports.recordHold({ reason: 'fix-prompt-too-large', head, round });
        return { stop: false, result: lastFixResult };
      }

      fixNumber += 1;
      const fixResult = await ports.runFix({ prompt, number: fixNumber });
      lastFixResult = fixResult;

      if (fixResult.outcome !== 'completed' || fixResult.stop === true) {
        return { stop: fixResult.stop, result: lastFixResult };
      }

      if (!fixHadEffect(head, fixResult.verifiedHead)) {
        await ports.recordHold({ reason: 'fix-no-effect', head, round });
        return { stop: false, result: lastFixResult };
      }

      head = fixResult.verifiedHead;
      if (!(await ports.mayContinue())) return { stop: true, result: lastFixResult };
    }
  } catch (error) {
    return { stop: true, error };
  }
};
