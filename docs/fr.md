# Netro

Cette intégration relie à Gladys un programmateur d'arrosage **Netro** (Sprite,
Spark, Pixie) et, si vous en avez une, une sonde **Whisperer**, par l'**API
publique officielle de Netro** (Netro Public API, `api.netrohome.com`). Il faut
une connexion à internet : Netro n'offre pas d'API locale.

Intégration non officielle, sans lien avec Netro, Inc.

Jamais testé avec un vrai appareil : elle a été écrite d'après le manuel de l'API publique de Netro et
vérifiée sur un faux serveur qui en reprend les réponses.

## Ce que vous obtenez

- **Le programmateur** : son état (en ligne, arrosage en cours, en veille, hors
  ligne…), « Arrosage en cours », « Veille », et le bouton « Arrêter tout
  l'arrosage ».
- **Chaque zone active** : « Arrosage » (oui/non), « Humidité du sol » (en %,
  estimée par Netro une fois par jour), et les boutons « Démarrer l'arrosage » et
  « Arrêter tout l'arrosage ».
- **La sonde Whisperer** : humidité du sol (%), température (°C), luminosité
  (lux).

## Configuration

1. Dans l'application Netro, ouvrez **Réglages**, votre programmateur, et notez
   son **numéro de série**. Pour une sonde : **Réglages**, **Sondes**, numéro de
   série.
2. Dans Gladys, saisissez ces numéros dans la configuration de l'intégration.
   Le numéro de série est la clé de l'API de Netro et donne tout accès à
   l'appareil : Gladys le garde dans sa base, ne le réaffiche jamais, et
   l'intégration ne l'envoie qu'à Netro. Il n'apparaît dans aucun journal, aucun
   état ni aucun fichier de l'intégration.
3. Ajoutez le programmateur, ses zones et la sonde depuis l'onglet
   **Découverte**.

Le bouton **Vérifier les appareils** affiche ce que Netro a répondu et les appels
restants pour la journée. Il ne relit pas plus vite que l'intervalle de
rafraîchissement ; après un numéro de série refusé, il le réessaie une fois.

## Lectures et quota de Netro

Netro accorde **2 000 appels par jour** à chaque numéro de série, remis à zéro à
minuit UTC. L'intégration lit :

- le programmateur toutes les 5 minutes par défaut (de 2 à 60 minutes), plus la
  liste des arrosages seulement pendant un arrosage ;
- l'humidité des zones une fois par heure ;
- la sonde toutes les 30 minutes (elle mesure environ une fois par heure) ; une
  mesure de plus de deux heures n'est pas publiée, et une même mesure n'est
  publiée qu'une fois.

Les appels du jour sont comptés et gardés dans `/data`, commandes comprises. Les
lectures s'arrêtent 100 appels avant la limite, pour garder de quoi démarrer et
arrêter. Les 10 derniers appels sont réservés à l'arrêt (l'arrêt et ses
3 renvois, plus une marge) : un démarrage qui ne les laisserait pas est refusé
sans rien envoyer. Si Netro
demande d'attendre (HTTP 429 ou 5xx), les lectures s'arrêtent de 1 minute à
6 heures ; si les appels du jour sont épuisés, jusqu'à la remise à zéro.

Un numéro de série refusé par Netro n'est plus envoyé : seules deux empreintes
de 8 bits sont gardées dans `/data`. Il est réessayé quand vous en saisissez un
autre ou que vous cliquez sur **Vérifier les appareils**.

## Démarrer et arrêter

Ce sont des boutons, pas des interrupteurs : un « tout éteindre » ou un
assistant vocal ne peut pas ouvrir une vanne par erreur.

**Démarrer** ouvre une vanne : c'est **désactivé par défaut**. Activez
« Autoriser le démarrage d'une zone » pour le permettre. La zone arrose pendant
la durée configurée (de 1 à 60 minutes, 10 par défaut) et le programmateur
referme seul la vanne. Avant d'envoyer, l'intégration relit le programmateur : la
zone doit être active et le programmateur en ligne ou en train d'arroser. Un
démarrage est refusé sans rien envoyer si l'option est désactivée, si le
programmateur est en veille ou hors ligne, si Netro a demandé d'attendre, si les
appels du jour sont épuisés, si un démarrage ne laisserait pas les 10 appels réservés à l'arrêt, si Netro a refusé le numéro de série, si `/data` ne peut pas être écrit, si un autre démarrage est en cours d'envoi, si un arrêt
attend encore d'être envoyé (10 minutes au plus), ou si une zone vient d'être démarrée et n'est pas
encore vue en arrosage (2 minutes au plus).

**Arrêter** ne demande aucune autorisation. L'API de Netro arrête le
programmateur entier (l'arrosage en cours et les arrosages manuels à venir) :
chaque bouton Arrêter arrête donc toutes les zones. L'arrêt n'est retenu ni par
l'option, ni par une pause demandée par Netro, ni par les appels mis de côté, ni
par un numéro de série refusé, ni par une lecture ou un démarrage en cours, ni
par `/data` ; il annule un démarrage pas encore envoyé.

L'arrêt est refusé sans envoi dans un seul cas : **aucun numéro de série du
programmateur** n'est connu (configuration vide, pas encore lue depuis Gladys, ou
numéro de série contenant un caractère interdit). Il n'attend jamais la lecture
de `/data`.
Netro peut ensuite le refuser (numéro de série refusé, appels du jour épuisés).
S'il n'a pas pu partir ou n'a pas été confirmé, il est gardé dans `/data` et
renvoyé 20 secondes, 1 minute et 3 minutes plus tard (3 renvois en tout, dans
les 10 minutes, redémarrages compris), y compris après un redémarrage de
l'intégration, avant la première lecture. Pendant les 2 minutes qui suivent un
arrêt, si une lecture montre encore un arrosage commencé avant lui, il est
renvoyé (3 fois au plus) ; un arrosage lancé ensuite par Netro ou par
l'application n'est pas visé. Après un redémarrage dans ces 2 minutes, le
programmateur est relu sans attendre l'intervalle.

Une commande part dans les 2,8 secondes et reçoit sa réponse dans les
3,5 secondes. Les délais (pauses, gardes, renvois) suivent une horloge qui ne
saute pas : une remise à l'heure du système ne les raccourcit ni ne les allonge.

Si une commande a pu partir sans réponse claire, Gladys affiche « envoyée, sans
confirmation » et relit le programmateur 15 et 45 secondes plus tard.

## Limites connues

- Un seul programmateur et une seule sonde par installation.
- Les identifiants des appareils dans Gladys ne contiennent pas le numéro de
  série (c'est un secret) : remplacer le programmateur garde les mêmes appareils
  Gladys.
- La réponse de `info.json` pour une sonde n'est pas décrite par le manuel de
  Netro : son nom peut rester « Netro Whisperer ». Une erreur de `info.json`
  pour la sonde n'empêche jamais de la lire : seule `sensor_data.json` peut faire
  refuser son numéro de série.

Netro et son logo sont des marques de Netro, Inc. Cette intégration est non officielle, sans lien avec Netro, Inc. ni approuvée par Netro, Inc.
