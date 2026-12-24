/**
 * How fast providers are, for picking one (see picker.ts). With a ComputeSDK account, its newest build tests replace
 * the ones here, and VM Bridge's own wakes count more than these the more of them there are.
 */

/**
 * Seconds a provider takes in ComputeSDK's weekly build test, which clones, installs and type-checks a real repository:
 * the median of the runs of 11 and 18 December 2026. Null: most of its runs failed. bead and Instabox failed the only
 * run they were in, which says too little, and boxd, Cubicle, Vast.ai and AWS are not tested.
 */
export const buildSeconds: Record<string, number | null> = {
  agent37: 164,
  amber: null,
  archil: 53,
  beam: 71,
  blaxel: 58,
  boat: 73,
  briq: 65,
  cloudflare: 78,
  codesandbox: null,
  daytona: 43,
  e2b: 85,
  freestyle: 117,
  groundbox: 54,
  isorun: 39,
  kubi: 257,
  lithosbox: 46,
  microsandbox: 56,
  miosa: null,
  modal: 48,
  mosaic: 39,
  namespace: 46,
  novita: 71,
  orble: 49,
  promigence: 32,
  railway: 284,
  sail: 74,
  sandbox0: null,
  sfcompute: null,
  sprites: null,
  superserve: 53,
  tensorlake: 62,
  uno: 56,
  upstash: 54,
  vercel: 75,
};

/** Seconds from asleep to a working T3, measured by VM Bridge once per provider in November and December 2026. */
export const wakeSeconds: Record<"direct" | "computesdk", Record<string, number>> = {
  direct: {
    agent37: 6,
    boat: 21,
    boxd: 9,
    cubicle: 8,
    daytona: 11,
    e2b: 16,
    freestyle: 8,
    instabox: 11,
    kubi: 24,
    microsandbox: 35,
    railway: 56,
    superserve: 16,
    vast: 56,
  },
  computesdk: {
    agent37: 37,
    archil: 29,
    beam: 84,
    boat: 68,
    cloudflare: 38,
    codesandbox: 62,
    daytona: 27,
    e2b: 36,
    freestyle: 34,
    groundbox: 48,
    lithosbox: 21,
    modal: 20,
    namespace: 21,
    novita: 39,
    orble: 26,
    promigence: 21,
    sail: 32,
    sprites: 83,
    superserve: 25,
    tensorlake: 28,
    uno: 67,
    upstash: 26,
    vercel: 46,
  },
};
