// -----------------------------------------------------------------------------
// The texts shown to the user (feature names, connection status, action
// answers, command refusals), in English and French.
// -----------------------------------------------------------------------------

const both = (en, fr) => ({ en, fr });

/** The text of a `{ en, fr }` in a language (French when missing). */
export const word = (text, language) => text?.[language] ?? text?.fr ?? String(text ?? '');

/** `{ en, fr }` -> one text with both, for the status and the action answers. */
export const join = (parts, separator = ' ') => ({
  en: parts.map((p) => p.en).join(separator),
  fr: parts.map((p) => p.fr).join(separator),
});

export const FEATURE_NAMES = {
  status: both('Status', 'État'),
  watering: both('Watering now', 'Arrosage en cours'),
  standby: both('Standby', 'Veille'),
  stopAll: both('Stop all watering', "Arrêter tout l'arrosage"),
  zoneWatering: both('Watering', 'Arrosage'),
  moisture: both('Soil moisture', 'Humidité du sol'),
  start: both('Start watering', "Démarrer l'arrosage"),
  zoneStop: both('Stop all watering', "Arrêter tout l'arrosage"),
  temperature: both('Temperature', 'Température'),
  light: both('Light', 'Luminosité'),
};

export const STATUS_WORDS = {
  STANDBY: both('standby', 'en veille'),
  SETUP: both('being set up', 'en configuration'),
  ONLINE: both('online', 'en ligne'),
  WATERING: both('watering', 'arrosage en cours'),
  OFFLINE: both('offline', 'hors ligne'),
  SLEEPING: both('sleeping', 'en sommeil'),
  POWEROFF: both('powered off', 'éteint'),
};

const ROLE_NAMES = {
  controller: both('controller', 'programmateur'),
  sensor: both('Whisperer sensor', 'sonde Whisperer'),
};
const roleName = (role) => ROLE_NAMES[role];

export const T = {
  noKey: both(
    'No Netro device yet: type the serial number of your controller (and of your Whisperer sensor, if any) in the configuration.',
    'Aucun appareil Netro pour le moment : saisissez le numéro de série de votre programmateur (et de votre sonde Whisperer, le cas échéant) dans la configuration.',
  ),
  invalidKey: (role) =>
    join(
      [
        roleName(role),
        both(
          ': the serial number holds a forbidden character (only letters and the numbers 0 to 9 are taken), not used.',
          ' : le numéro de série contient un caractère interdit (seuls les lettres et les numéros 0 à 9 sont acceptés), non utilisé.',
        ),
      ],
      '',
    ),
  refused: (role) =>
    join(
      [
        roleName(role),
        both(
          ': Netro refused the serial number (check it in the Netro app). No more reads until it changes or the "Check" button succeeds.',
          " : Netro a refusé le numéro de série (vérifiez-le dans l'application Netro). Plus aucune lecture tant qu'il ne change pas ou que le bouton « Vérifier » ne réussit pas.",
        ),
      ],
      '',
    ),
  wrongKind: (role) =>
    join(
      [
        roleName(role),
        role === 'controller'
          ? both(
              ': this serial number is a sensor, not a controller.',
              " : ce numéro de série est celui d'une sonde, pas d'un programmateur.",
            )
          : both(
              ': this serial number is a controller, not a sensor.',
              " : ce numéro de série est celui d'un programmateur, pas d'une sonde.",
            ),
      ],
      '',
    ),
  ok: (name, zones, status) =>
    both(`${name}: ${zones} zone(s), ${status.en}.`, `${name} : ${zones} zone(s), ${status.fr}.`),
  sensorOk: (name) => both(`${name}: read.`, `${name} : lu.`),
  sensorStale: (name) =>
    both(
      `${name}: no sample of the last two hours.`,
      `${name} : aucune mesure des deux dernières heures.`,
    ),
  failed: (role, reason) =>
    join(
      [
        roleName(role),
        both(`: Netro does not answer (${reason}).`, ` : Netro ne répond pas (${reason}).`),
      ],
      '',
    ),
  paused: (role, minutes) =>
    join(
      [
        roleName(role),
        both(
          `: Netro asked to wait, next read in ${minutes} min.`,
          ` : Netro a demandé d'attendre, prochaine lecture dans ${minutes} min.`,
        ),
      ],
      '',
    ),
  quota: (role) =>
    join(
      [
        roleName(role),
        both(
          ': the daily calls of this serial number are spent (2,000 a day, reset at midnight UTC). Reads resume after the reset; a stop is still sent.',
          ' : les appels du jour de ce numéro de série sont épuisés (2 000 par jour, remis à zéro à minuit UTC). Les lectures reprennent après ; un arrêt part quand même.',
        ),
      ],
      '',
    ),
  reserve: (role) =>
    join(
      [
        roleName(role),
        both(
          ': the last calls of the day are kept for the commands; reads resume after midnight UTC.',
          ' : les derniers appels du jour sont gardés pour les commandes ; les lectures reprennent après minuit UTC.',
        ),
      ],
      '',
    ),
  waiting: both('Waiting for the first read.', 'En attente de la première lecture.'),
  storeUnreadable: both(
    'The saved state (/data) cannot be read: starting is refused until it can be.',
    "L'état enregistré (/data) ne peut pas être lu : le démarrage est refusé tant qu'il ne l'est pas.",
  ),
  configFailed: both(
    'The configuration could not be read from Gladys; trying again.',
    "La configuration n'a pas pu être lue depuis Gladys ; nouvel essai en cours.",
  ),
  quotaLeft: (left) => both(`Calls left today: ${left}.`, `Appels restants aujourd'hui : ${left}.`),
  checkNotDue: (seconds) =>
    both(
      `Not read again yet (never sooner than the refresh interval): next read within ${seconds} s.`,
      `Pas encore relu (jamais plus vite que l'intervalle de rafraîchissement) : prochaine lecture d'ici ${seconds} s.`,
    ),
};

export const ERRORS = {
  unknownDevice: both('Unknown device.', 'Appareil inconnu.'),
  readOnly: both('This feature is read only.', 'Cette fonctionnalité est en lecture seule.'),
  badValue: both('Unexpected value.', 'Valeur inattendue.'),
  startDisabled: both(
    'Starting a zone is not allowed: turn on "Allow starting a zone" in the configuration.',
    "Le démarrage d'une zone n'est pas autorisé : activez « Autoriser le démarrage d'une zone » dans la configuration.",
  ),
  noKey: both(
    'No controller serial number: nothing sent.',
    'Pas de numéro de série du programmateur : rien n’a été envoyé.',
  ),
  keyRefused: both(
    'Netro refused the controller serial number: nothing sent.',
    'Netro a refusé le numéro de série du programmateur : rien n’a été envoyé.',
  ),
  unknownZone: both(
    'This zone is not an enabled zone of the controller: nothing sent.',
    "Cette zone n'est pas une zone active du programmateur : rien n'a été envoyé.",
  ),
  paused: both(
    'Netro asked to wait: nothing sent.',
    "Netro a demandé d'attendre : rien n'a été envoyé.",
  ),
  quota: both(
    'The daily calls of the controller are spent: nothing sent.',
    "Les appels du jour du programmateur sont épuisés : rien n'a été envoyé.",
  ),
  storeUnreadable: both(
    'The saved state (/data) cannot be read or written: nothing sent.',
    "L'état enregistré (/data) ne peut pas être lu ou écrit : rien n'a été envoyé.",
  ),
  busy: both(
    'Another start is on its way: nothing sent.',
    "Un autre démarrage est en cours d'envoi : rien n'a été envoyé.",
  ),
  stopRunning: both(
    'A stop was sent just now: nothing sent. Try again in two minutes.',
    "Un arrêt vient d'être envoyé : rien n'a été envoyé. Réessayez dans deux minutes.",
  ),
  justStarted: both(
    'A zone was started just now and is not read watering yet: nothing sent. Try again in two minutes.',
    "Une zone vient d'être démarrée et n'est pas encore lue en arrosage : rien n'a été envoyé. Réessayez dans deux minutes.",
  ),
  unknownState: both(
    'The state of the controller could not be read just now: nothing sent.',
    "L'état du programmateur n'a pas pu être lu à l'instant : rien n'a été envoyé.",
  ),
  notReady: (status) =>
    both(
      `The controller is ${status.en}: nothing sent.`,
      `Le programmateur est ${status.fr} : rien n'a été envoyé.`,
    ),
  alreadyWatering: both(
    'This zone is already watering: nothing sent.',
    "Cette zone arrose déjà : rien n'a été envoyé.",
  ),
  cancelled: both(
    'Cancelled by a stop command: nothing sent.',
    "Annulée par une commande d'arrêt : rien n'a été envoyé.",
  ),
  configChanged: both(
    'The configuration changed meanwhile: nothing sent.',
    "La configuration a changé entre-temps : rien n'a été envoyé.",
  ),
  tooSlow: both(
    'Netro could not be reached in time: nothing sent.',
    "Netro n'a pas pu être joint à temps : rien n'a été envoyé.",
  ),
  refused: (reason) =>
    both(`Netro refused the command (${reason}).`, `Netro a refusé la commande (${reason}).`),
  notSent: (reason) =>
    both(
      `Netro could not be reached (${reason}): nothing sent.`,
      `Netro n'a pas pu être joint (${reason}) : rien n'a été envoyé.`,
    ),
  sentUnconfirmed: (reason) =>
    both(
      `Command sent, without confirmation (${reason}): check the controller in a minute.`,
      `Commande envoyée, sans confirmation (${reason}) : vérifiez le programmateur dans une minute.`,
    ),
  stopKept: (reason) =>
    both(
      `The stop could not be confirmed (${reason}): Gladys sends it again within the next minutes (3 times at most). Check the Netro app.`,
      `L'arrêt n'a pas pu être confirmé (${reason}) : Gladys le renvoie dans les minutes qui viennent (3 fois au plus). Vérifiez l'application Netro.`,
    ),
};
