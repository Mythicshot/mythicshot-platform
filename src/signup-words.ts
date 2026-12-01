// Every sentence open sign-up adds or changes (the SIGNUP setting, src/signup.ts), in one place so
// the owner can read and approve them together. UNAPPROVED wording: all of it is proposed and waits
// for the owner's yes before a release. Nothing here is shown on a site with SIGNUP=invite (the
// default): the sign-in page, its answers and its mail are then exactly as before.
//
// Fixed text only: never an address, a code or a name. The two places that show an address (the
// "sent" sentence and the sign-up page's lead) set it through textContent in the page's script.

/** The startup line for a SIGNUP that is neither `invite` nor `open`. It names the setting and never repeats the value. */
export const SIGNUP_UNUSABLE = "signup: invite-only, because SIGNUP is neither invite nor open. The site runs; nobody can sign up without an invite.";

/** The longest SIGNUP_NEXT_URL taken, in characters (src/signup.ts), and the longest the pages follow. */
export const SIGNUP_NEXT_MAX = 300;

/** The startup line for a SIGNUP_NEXT_URL that cannot be used. It names the setting and never repeats the value. */
export const SIGNUP_NEXT_UNUSABLE = "signup: SIGNUP_NEXT_URL is not a usable address, so new accounts land on the dashboard as before. The site runs.";

/** The startup line for a SIGNUP_DAILY_LIMIT that cannot be used, on a site with SIGNUP=open. It never repeats the value. */
export const SIGNUP_LIMIT_UNUSABLE = "signup: SIGNUP_DAILY_LIMIT is not a whole number from 0 to 100000, so it is 200. The site runs.";

/** The sign-in page with SIGNUP=open: what replaces the invite-only page's sentences. */
export const OPEN_SIGNIN_WORDS = {
  heading: "Sign in or sign up",
  lead: "Enter your email address and we will send you a link. It signs you in, or makes your account if you are new. There is no password.",
  button: "Send me a link",
  /** Before and after the address the person typed, which the script sets as text. */
  sentBefore: "If ",
  sentAfter: " can be used here, an email is on its way. Its link works once and for 15 minutes.",
} as const;

/** The two mails sent to an address that has no account. */
export const SIGNUP_MAIL_WORDS = {
  subject: (name: string) => `Finish making your ${name} account`,
  open: (name: string) => `Open this link to make your ${name} account:`,
  works: "It works once and for 15 minutes. If you did not ask for it, ignore this mail: no account is made without the link.",
  pausedSubject: (name: string) => `${name} sign-up is paused for today`,
  paused: (name: string) => `Someone asked to make a ${name} account with this address, but sign-up is paused for today. Try again tomorrow.`,
  pausedNotYou: "If it was not you, ignore this mail: no account was made.",
} as const;

/**
 * The 30-day warning mail of a workspace whose trial was over the moment it was made (an address that
 * had a trial before), in place of "Your trial ends on …": it never says the trial ends. Its 7-day mail
 * is the ended subscription's (no "the links to them stop working": they were never up), and its 1-day
 * mail is everyone's.
 */
export const TRIAL_USED_MAIL_WORDS = {
  subject: "Your Mythicshot content is removed in 30 days",
  first: (removed: string) => `This address had a free trial before, so your account started without one. On ${removed} your tours, images and clips are removed and your account is closed.`,
} as const;

/** The sentences the two sign-up routes answer with, for the page to show as they are. */
export const SIGNUP_SAYS = {
  invalid: "This link no longer works. Ask for a new one on the sign-in page.",
  hasAccount: "This address already has an account. Sign in instead.",
  paused: "Sign-up is paused for today. Try again tomorrow.",
  closed: "Sign-up is closed on this site.",
  networkUnknown: "This site cannot tell which network this request comes from, so it cannot make an account from it.",
  badUsername: "Use 3 to 30 lowercase letters, digits and hyphens, starting with a letter.",
  reservedUsername: "That username cannot be chosen. Try another.",
  usernameTaken: "That username is taken. Try another.",
  signedIn: "You are signed in. Sign out first, then open the link again.",
  credentials: "send no token with this request",
  rateLimited: "Too many tries. Wait a few minutes and try again.",
} as const;

/** The fixed log lines of open sign-up. None holds an address, a code or a count. */
export const SIGNUP_LINES = {
  network: "signup: a network asked for more sign-up links than its limit; none was sent",
  domain: "signup: a mail domain was asked more sign-up links than its daily limit; none was sent",
  unknownNetwork: "signup: a sign-up link was asked from a network the site cannot tell, so none was sent. Behind a proxy, set CLIENT_ADDRESS_HEADER.",
  hour: "signup: the hourly limit of link mails was reached; none was sent",
  mailFailed: "mail: a sign-up mail could not be sent",
} as const;

/** The sign-up page (/signup), its states in the order the page has them. */
export const SIGNUP_PAGE_WORDS = {
  title: "Make your account",
  openingHeading: "Opening your link",
  chooseHeading: "Choose your username",
  /** Before the address, which the script sets as text, and after it. */
  chooseBefore: "This account will belong to ",
  chooseAfter: ", the address this link was sent to. Your username is how you appear here, and it cannot be changed later.",
  hint: "3 to 30 characters: lowercase letters, digits and hyphens.",
  create: "Create my account",
  noPassword: "You sign in with a link sent to your email address. There is no password.",
  deadHeading: "This link no longer works",
  deadLead: "A link works once and for 15 minutes. Ask for a new one on the sign-in page.",
  deadReload: "If you reloaded this page, open the link in your mail again.",
  deadSignin: "Ask for a new link",
  pausedHeading: "Sign-up is paused for today",
  pausedLead: "As many accounts as the site takes in a day were made today (UTC). Ask for a new link tomorrow.",
  closedHeading: "Sign-up is closed",
  closedLead: "This site is not taking new accounts.",
  backToSignin: "Back to sign in",
  takenHeading: "This address already has an account",
  takenLink: "Sign in instead.",
  hereHeading: "You are already signed in",
  hereLead: "This link is for a new account. If you have just used it, you are all set. Otherwise sign out first, then open the link from your mail again.",
  hereButton: "Go to the dashboard",
  // The script's own sentences.
  failed: "Something went wrong. Try again in a moment.",
  networkUnknown: "This site cannot take this request. Ask the site's operator.",
  waitBefore: "Too many tries. Wait ",
  waitMinutes: " minutes and try again.",
  waitOneMinute: "Too many tries. Wait 1 minute and try again.",
  creating: "Creating…",
} as const;
