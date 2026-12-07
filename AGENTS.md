# AGENTS.md

## Einstieg fuer neue Chats

- README.md beschreibt das oeffentliche Verhalten und die Zusagen an Nutzer;
  diese Datei beschreibt Aufbau, Invarianten und Arbeitsregeln.
- Vor Release-Arbeiten [docs/RELEASING.md](docs/RELEASING.md) lesen.
- Danach `git status --short --branch`, `git log -5 --oneline`, `package.json`
  und `CHANGELOG.md` pruefen. Lokale Aenderungen nicht ueberschreiben.

## Projektziel

Eigenstaendiges Node-RED-npm-Paket mit einer persistenten Message-Queue, die
eine gezaehlte Anzahl Nachrichten auf Anforderung ausgibt.

## Paket

- GitHub-Repository: Harpau/node-red-contrib-msg-queue
- npm-Paketname: @compeso/node-red-contrib-msg-queue
- Node-RED-Typen: `msg-queue`, `msg-queue control`
- Sichtbare Node-Namen: `msg queue`, `msg queue control`
- Keine Laufzeitabhaengigkeiten. Keine neue hinzufuegen, ohne vorher den Grund
  zu erklaeren.

## Verhalten der Nodes

### msg-queue

- Ein Eingang, ein Ausgang. Speichert jede eingehende Nachricht und gibt
  Nachrichten in der Reihenfolge ihres Eintreffens aus (FIFO).
- Fuehrt eine Ausgabe-Anzahl. Eine neue Queue beginnt mit 0.
- Ist die Queue leer und die Anzahl groesser 0, wird eine eintreffende
  Nachricht direkt und unveraendert durchgeleitet (nicht gespeichert).
- Nachrichten und Ausgabe-Anzahl ueberstehen Deploy, Neustart von Node-RED,
  Neustart des Rechners und einen Absturz des Node-RED-Prozesses.

### msg-queue control

- Ein Eingang, kein Ausgang. Verweist ueber die Eigenschaft `queue` auf die
  Node-ID einer Queue. Beliebig viele Steuerungs-Nodes je Queue.
- `msg.payload` als ganze Zahl ab 0 (oder Ziffernfolge als String) setzt die
  Ausgabe-Anzahl und ersetzt den Rest der bisherigen; 0 stoppt.
- `msg.reset` (Eigenschaft vorhanden, Wert egal) leert die Queue und setzt die
  Anzahl auf 0; `msg.payload` wird dann ignoriert.
- Alles andere ist ein Fehler ueber `done(err)` (fuer `catch`-Nodes) und laesst
  die Queue unveraendert.

Diese Semantik ist mit dem Benutzer abgestimmt. Nicht ohne Auftrag aendern.

## Aufbau

- `nodes/msg-queue.js`: Node-Logik (Durchleiten, Ausgabe, Status, Abschluss).
- `nodes/msg-queue-control.js`: Steuerungs-Node; ruft `setReleaseCount` und
  `resetQueue` des Queue-Nodes auf.
- `lib/journal.js`: persistenter Speicher (Segmentdateien, Wiederherstellung).
  Das Dateiformat steht im Kopfkommentar.
- `lib/codec.js`: Serialisierung der Nachrichten (V8-Format) und Entfernen
  nicht speicherbarer Teile.
- `lib/crc32.js`: CRC-32, nutzt `zlib.crc32`, wo vorhanden.
- `nodes/*.html`, `nodes/locales/{en-US,de}`: Editor, Hilfetexte, Texte.
- `test/*.test.js`: Unit-Tests ohne Node-RED. `test/support.js` enthaelt die
  Laufzeit-Attrappe.
- `e2e/run.js`: End-to-End-Test gegen ein echtes Node-RED.
  `e2e/dev.js`: lokales Node-RED zum Ausprobieren (`npm run dev`).

## Invarianten des Speichers

Diese Punkte tragen die Zusagen aus der README. Aenderungen daran brauchen
einen Test, der den Fehlerfall zeigt.

- Jede Aenderung wird als Datensatz angehaengt und synchron an das
  Betriebssystem uebergeben (`writevSync`), bevor der Node weiterarbeitet.
  Deshalb verliert ein Absturz des Node-RED-Prozesses nichts.
- Der Vermerk ueber eine Ausgabe (State-Datensatz mit `head` und `remaining`)
  wird geschrieben, bevor die Nachricht gesendet wird. Deshalb wird eine
  Nachricht nach einem Neustart nicht erneut gesendet.
- `fsync` laeuft asynchron und gebuendelt, standardmaessig 100 ms nach der
  ersten ungesicherten Aenderung. `done()` einer gespeicherten Nachricht wird
  erst danach aufgerufen. Nicht auf "fsync nach jedem Schreiben ohne Pause"
  umstellen: Auf macOS und Windows blockiert ein Schreibzugriff, der die Datei
  vergroessert, solange ein fsync auf derselben Datei laeuft.
- Jede Segmentdatei beginnt mit einem State-Datensatz. Aeltere Segmente werden
  erst geloescht, wenn der State, der ihre Nachrichten als ausgegeben vermerkt,
  per fsync gesichert ist.
- Sequenznummern steigen ueber die gesamte Lebensdauer einer Queue und werden
  nie wiederverwendet (`next` im State-Datensatz).
- Jeder Datensatz hat eine CRC-32. Ein unvollstaendiger Datensatz am Ende der
  neuesten Datei wird beim Start abgeschnitten; Schaeden an anderer Stelle
  werden uebersprungen und als Fehler gemeldet.
- Gelesene Nutzdaten werden kopiert: `v8.deserialize` liefert Buffer, die auf
  den Eingabepuffer zeigen.
- Der Queue-Node gibt pro Durchlauf der Event-Loop eine Nachricht aus
  (`DRAIN_BATCH`). Ein groesserer Wert vergroessert die Zahl der Nachrichten,
  die bei einem Absturz unterwegs verloren gehen koennen.
- Das Verzeichnis einer Queue wird nur geloescht, wenn der Node entfernt wurde
  und die Queue leer ist. Node-RED meldet auch deaktivierte Nodes als
  "removed"; gespeicherte Nachrichten werden nie automatisch geloescht.
- Aenderungen am Dateiformat erhoehen `FORMAT_VERSION` und brauchen einen
  Lesepfad fuer vorhandene Daten. Eine unbekannte Version wird abgelehnt, ohne
  Dateien zu veraendern.

## Editor

- Der Steuerungs-Node deklariert `queue` mit `type: "msg-queue"`. Dadurch
  haengt der Editor die Referenz beim Kopieren und Importieren um und
  validiert sie. Das Auswahlfeld heisst absichtlich nicht `node-input-queue`:
  Mit dieser ID behandelt der Editor die Eigenschaft beim Speichern wie einen
  Konfigurations-Node und scheitert. Der Wert wird in `oneditsave` gesetzt.
- Texte gehoeren in die Kataloge unter `nodes/locales`. Englisch und Deutsch
  muessen dieselben Schluessel und Platzhalter haben; ein Test prueft das.

## Versions- und Kompatibilitaetsregeln

- Node.js-Mindestversion: >=22.0.0
- Node-RED-Mindestversion: >=4.0.0 (`node-red.version` und
  `engines.node-red` muessen uebereinstimmen)
- Versionen in package.json und package-lock.json muessen uebereinstimmen.
  Bereits veroeffentlichte Versionen und Release-Tags nicht ueberschreiben.

## Testregeln

Vor jedem groesseren Abschluss ausfuehren:

```bash
npm test
npm run test:e2e
npm run pack:check
```

- `npm run test:e2e` braucht ein Node-RED: global installiert, als
  `node_modules/node-red` (`npm install --no-save node-red`) oder ueber
  `NODE_RED_DIR`.
- Die CI (`.github/workflows/ci.yml`) fuehrt die Unit-Tests auf Node.js
  22.0.0, 22, 24 und 26 unter Linux sowie auf Windows und macOS aus, und den
  End-to-End-Test mit Node-RED 4.0.0, 4.x und der neuesten Version.
- Ein echter fsync dauert auf macOS etwa 20 ms. Tests, die eine Queue oft
  oeffnen, verwenden deshalb `fastFs` aus `test/support.js`. Abstuerze werden
  durch Kopieren oder Abschneiden der Dateien simuliert, nicht durch
  ausgelassene fsyncs.
- Tests muessen pruefen, was sie behaupten. Bei Aenderungen am Speicher den
  Fehler probeweise einbauen und sehen, dass ein Test rot wird.

## Nicht-Ziele

- Keine Prioritaeten, kein Ablauf von Nachrichten, keine Groessenbegrenzung.
- Keine Bestaetigungen (Acks) nachgelagerter Nodes.
- Keine gemeinsame Nutzung einer Queue durch mehrere Node-RED-Instanzen.
- Kein npm publish, kein Push, kein Release und keine Veroeffentlichung auf
  flows.nodered.org ohne ausdrueckliche menschliche Freigabe.
