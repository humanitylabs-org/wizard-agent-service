// The chat onboarding's run note (wizard-ux core/chat-onboarding.js; Miguel's real-Mac test, 11 Dec 2026: he typed a
// question in the "Meet <name>" chat and the agent had no idea a setup flow was showing there).
//
// The flow's lines and buttons are scripted by the shell and never sent to the agent, and short replies to a step
// (done, next, skip, later...) are handled by the shell too. Anything else the owner types in that chat reaches the
// agent, so each run in that chat gets one note with where the onboarding stands: the steps, which is current, which
// are done or left for later, and that the owner can tap "Continue setup" (or say "finish setup") to go on.
// Only in the onboarding chat, and only while the flow is unfinished. Context only: the agent never drives the flow.

const STEP_NAMES = Object.freeze({ importer: 'Importer (bring chats from ChatGPT/Claude)', phone: 'Phone (put the Wizard on your phone with the companion app)', messenger: 'Messages (connect WhatsApp, Telegram, Slack... in one inbox)', feedback: 'Feedback (tell the team what is broken or what you want)' })
// Feedback was a fourth step (wizard-ux#2920) until Miguel dropped it (16 Dec 2026, wizard-ux PR 3030: three steps; the
// owner tells the agent about bugs and wishes). Only a box that already showed it still names it (its line in the log,
// its outcome, or it is the current step); the shell moves such a box on to Finish.
const hasFeedback = o => o.at === 'feedback' || !!o.steps?.feedback || (Array.isArray(o.log) && o.log.some((e) => typeof e === 'string' && /^(bot:feedback|me:feedback\.)/.test(e)))
const stepsOf = o => Object.keys(STEP_NAMES).filter((k) => k !== 'feedback' || hasFeedback(o))

const leftLater = (o, k) => Array.isArray(o.log) && o.log.some((e) => typeof e === 'string' && e.startsWith(`me:${k}.later`))

/** The note for a run in `sessionId`, or '' (not the onboarding chat, no flow, or the flow is over). */
export function chatOnboardingNote(onboarding, sessionId) {
  const o = onboarding
  if (!o || typeof o !== 'object' || typeof o.chat !== 'string' || !o.chat || o.chat !== sessionId) return ''
  if (o.at === 'done' || !Array.isArray(o.log) || !o.log.length) return ''
  const steps = o.steps && typeof o.steps === 'object' ? o.steps : {}
  const status = (k) => steps[k] === 'done' ? 'done' : steps[k] === 'skipped' ? 'skipped' : o.at === k && !o.paused ? 'current' : leftLater(o, k) ? 'left for later' : 'not started'
  const STEPS = stepsOf(o)
  const list = STEPS.map((k, i) => `${i + 1}. ${STEP_NAMES[k]}: ${status(k)}`).join('; ')
  const where = o.paused ? 'paused (the owner chose to chat first)' : o.at === 'welcome' ? 'at the welcome' : o.at === 'finish' ? 'at the last question (daily tips for five days: yes or no)' : `on step ${STEPS.indexOf(o.at) + 1}`
  return [
    `Onboarding: this chat is the owner's setup chat. The app shows scripted setup messages and buttons here that you do not see and never write; the owner's taps and short replies (done, next, skip, later) are handled by the app and never reach you.`,
    `Setup is ${where}. Steps: ${list}.`,
    `Answer what the owner asks in a sentence or two, about setup or anything else. To go on with setup they tap "Continue setup" in this chat (or type "finish setup"); point them there instead of guessing what they finished, and do not repeat the steps' instructions unless asked.`,
  ].join(' ')
}
