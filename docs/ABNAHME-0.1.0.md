# Lokale Abnahme für Version 0.1.0

Geprüft wurde der lokale Arbeitsbaum auf Basis von `ebf679f`. Die Nummern entsprechen dem [freigegebenen Behebungsplan](BEHEBUNGSPLAN.md).

## Nachweise zu den 15 Befunden

| Nr. | Ergebnis und Nachweis |
|---|---|
| 1 | Bei abgewiesenem Schreiben von Freigabe, Ausgabezustand, Direktdurchleitung oder Reset bleiben Leseposition, FIFO und Zähler konsistent. Die Tests vergleichen den laufenden Zustand mit einer vor dem Schließen gezogenen Kopie und prüfen den erneuten Versuch. Eine erfolgreiche Freigabe wurde nach Wiederöffnen genau einmal gezählt. [Node-Tests](../test/nodes.test.js) |
| 2 | Getrennte IDs wie `linie A`, `linie_A`, `ARCHIV` und `archiv` liefern nach Deploy und Neustart am jeweils eigenen Ausgang. Eindeutige Altbestände bleiben lesbar. Mehrdeutige oder parallel vorhandene Alt- und Neubestände werden vor dem Öffnen gemeldet. Dateilisten und Inhalte bleiben im Konfliktfall erhalten. [Identitätstests](../test/identity.test.js) · [Importierte Flows](../e2e/regressions.js) |
| 3 | Ein echter Function-Node erzeugt einen Payload mit Messwert 42 und Callback sowie eine zweite, vollständig neu erzeugte Nachricht. Nach dem Neustart stimmen Nutzdaten, gemeinsame Referenzen und Zyklen. Die Warnungen nennen die beiden tatsächlich entfernten Callback-Eigenschaften. [Integrationstest](../e2e/regressions.js) |
| 4 | 50 aufeinanderfolgende Freigaben zu je 1 ersetzen sich vor dem nächsten geplanten Ausgabedurchlauf. Der Test beobachtet Zähler, Rückstand und tatsächliche Ausgabe. FIFO, Stoppen mit 0 und Wiederaufnahme nach Prozessabbruch sind ebenfalls abgedeckt. [Node-Tests](../test/nodes.test.js) · [Node-RED-Lauf](../e2e/run.js) |
| 5 | Trifft B während des später fehlschlagenden Flushs für A ein, erreicht auch B genau ein Ergebnis ohne weiteren Eingang. Rotation und Schließen während eines laufenden Flushs sind separat geprüft. [Journal-I/O](../test/journal-io.test.js) |
| 6 | Auf POSIX prüft eine Dateisystem-Attrappe die Reihenfolge der Sicherung neuer Verzeichniseinträge und injiziert Fehler beim Datei- und Verzeichnis-Flush. Wenn ein Rotationsfehler keine eindeutige Fortsetzung erlaubt, müssen spätere Bestätigungen auf dem alten Segment ausbleiben. Die README beschreibt die Windows-Grenze beim Verzeichnis-Flush. [Journal-I/O](../test/journal-io.test.js) · [Speicherzusagen](../README.md) |
| 7 | Wird der Kopf des zweiten von fünf Segmenten beschädigt, bleiben die Nachrichten 1, 3, 4 und 5 lesbar und die Wiederherstellung meldet den Schaden. Für eine abgebrochene Anlage des letzten Segments gilt der eigene Wiederherstellungspfad. [Journal-I/O](../test/journal-io.test.js) |
| 8 | Vor einem Segment unbekannter Version liegt eine kurze Datei. Der Öffnungsversuch schlägt fehl. Dateiliste und die Bytes aller Segmente sind danach identisch. [Journal-I/O](../test/journal-io.test.js) |
| 9 | Im importierten Beispiel startet der erste Job manuell. Nach Neustart mit gespeichertem Restzähler 1 ergibt sich für zwei neue Jobs die Reihenfolge `Start A, Ende A, Start B, Ende B`. [Beispieltest](../e2e/regressions.js) |
| 10 | `"008"` setzt den Zähler auf 8. Leerraum, Tabulator und Zeilenumbruch führen zum Fehler, die Queue behält ihren Zustand. Ein vorhandenes `msg.reset` hat Vorrang. [Steuerungstests](../test/nodes.test.js) |
| 11 | Beim Entfernen einer belegten Subflow-Instanz meldet die Warnung deren Verzeichnis. Die Daten bleiben erhalten und die zweite Instanz kann unabhängig weiterarbeiten. [Subflow-Szenario](../e2e/run.js) |
| 12 | Eine deaktivierte, leere Queue behält den Restzähler 2. Beim echten Löschen entfernt der Node seine Journaldateien. Fremde Dateien bleiben erhalten. [Identitätstests](../test/identity.test.js) · [Lifecycle-Szenario](../e2e/run.js) |
| 13 | Auswahlliste und Validator prüfen Typ und Erreichbarkeit. Gültige Ziele, ein Debug-Node, ein fehlendes Ziel und ein fremder Subflow sind abgedeckt. Bei kopierten Queues wird die Steuerreferenz auf die neue ID umgesetzt. [Editorprüfung](../test/package.test.js) |
| 14 | Gespeicherte Fehler behalten ihren Typ, ihre Meldung und eigene aufzählbare Datenfelder wie `code` und `syscall`. Der Upgrade-Test öffnet ein mit `ebf679f` erzeugtes Journal mit zwei Nachrichten und Restzähler 1 und liest anschließend alte und neue Daten in FIFO-Reihenfolge. [Codec-Tests](../test/codec.test.js) · [Upgrade-Test](../test/upgrade.test.js) |
| 15 | Die README beschreibt 8 MiB als Zielgröße der Rotation. Eine 9-MiB-Nachricht wird als Ganzes verarbeitet und nach Neustart auf Länge, Typ und bytegleiche Ausgabe geprüft. [Upgrade- und Großnachrichtentest](../test/upgrade.test.js) |

## Geprüftes npm-Paket

Der lokale Release-Kandidat unter `dist/compeso-node-red-contrib-msg-queue-0.1.0.tgz` enthält `@compeso/node-red-contrib-msg-queue@0.1.0` ohne Laufzeitabhängigkeiten. Mit `npm pack` lässt sich das Archiv im aktuellen Verzeichnis erzeugen und mit den folgenden Prüfsummen vergleichen. Die 24 Dateien im Archiv stimmen byteweise mit dem geprüften Arbeitsbaum überein. Das Archiv ist 34.243 Bytes groß. Ein zweiter Packlauf erzeugte ein bytegleiches Archiv.

| Prüfsumme | Wert |
|---|---|
| SHA-1 laut npm und den drei Integrationstestläufen | `5cd44edba51b7702b9dd7fb1dfce0885312df6f6` |
| SHA-256 des Archivs | `d776ef0eb50157ab612b535e30203b0f43a946ce63d36a305712f58baf761edf` |

| Pfad im Paket | Dateien |
|---|---|
| Paketwurzel | `package.json`, `README.md`, `CHANGELOG.md`, `LICENSE` |
| `lib/` | `codec.js`, `crc32.js`, `journal.js`, `queue-directory.js` |
| `nodes/` | `msg-queue.js`, `msg-queue.html`, `msg-queue-control.js`, `msg-queue-control.html` |
| `nodes/icons/` | `msg-queue.svg`, `msg-queue-control.svg` |
| `nodes/locales/de/` und `nodes/locales/en-US/` | Jeweils `msg-queue.json`, `msg-queue.html`, `msg-queue-control.json`, `msg-queue-control.html` |
| `examples/` | `01-basics.json`, `02-one-at-a-time.json` |

## Lokale Prüfungen

Die Tests liefen auf macOS. Für Node.js 22.22.1 kam die mit Visual Studio Code installierte Node-Laufzeit im Node-Modus zum Einsatz. Bei den Integrationstests zählt der Test-Runner 22 Szenarien und den umschließenden Test.

| Node.js | Node-RED | Unit-Tests | Integrationstests am npm-Paket |
|---|---|---|---|
| 22.22.1 | 4.0.0 | 140 bestanden | 23 bestanden |
| 24.22.3 | 4.1.18 | 140 bestanden | 23 bestanden |
| 26.12.1 | 5.0.7 | 140 bestanden | 23 bestanden |

Der Standardaufruf `npm run test:e2e` konnte auf `127.0.0.1` keinen Port öffnen (`listen EPERM`). Für die drei lokalen Läufe verband ein temporärer Adapter den Testtreiber über speicherinterne Streams und Prozesskommunikation mit den HTTP-Routen eines echten Node-RED-Kindprozesses. Paketinstallation, Testfälle, Deploys, Neustarts und Prozessabbrüche liefen mit den regulären Prüfbedingungen. Unter Node-RED 5.0.7 beendete der Test den Prozess nach 2.588 Ausgaben. Eine Nachricht war zu diesem Zeitpunkt unterwegs. Nach Wiederanlauf gab es keine doppelte Ausgabe.

`npm ci`, `npm run pack:check` und `git diff --check` waren erfolgreich. `npm audit` meldete null bekannte Schwachstellen. Die Editor-Clients von Node-RED 4.0.0, 4.1.18 und 5.0.7 wurden mit simuliertem Browser-DOM auf Öffnen und Speichern beider Dialoge, Umhängen der Referenzen, Zielvalidierung und Hilfetexte auf Deutsch und Englisch geprüft.

## Gegenproben und Auswirkungen

- Sechs Integrationstests wiesen ihre jeweiligen Fehler am Ausgangscommit nach. Bei den Speicherprüfungen ließen unter anderem gezielt wieder eingebaute Fehler in der Rotationsbereinigung, der Freigabe und der Bestätigung wartender Eingänge die zugehörigen Tests scheitern.
- Ein zusätzlicher Modelltest verglich nach jeder von 1.200 Operationen den laufenden Zustand und eine frisch geöffnete Journalkopie mit der erwarteten Nachrichtenfolge und dem Restzähler. Er umfasste injizierte Schreib- und Synchronisierungsfehler. Bei einem separaten Test mit synchronem Rückfluss über einen echten Complete-Node blieben während einer Rotation alle Nachrichten in der Reihenfolge A, B, C erhalten.
- Beim parallelen Lauf auf drei Node.js-Versionen schlug ein bestehender Statustest auf Node.js 24 fehl. Er setzte voraus, dass 50 Schreibvorgänge schnell genug abgeschlossen sind. Der korrigierte Test verwendet eine kontrollierte Uhr und prüft das Verhalten unmittelbar vor und an der Intervallgrenze. Eine zur Gegenprobe eingebaute sofortige Statusausgabe ließ ihn mit 51 statt einer Meldung scheitern.
- Beim Upgrade liest der Kandidat Journalformat 1 und schreibt neue Segmente im Format 2. Für mehrdeutige alte Verzeichnisnamen sind eine Sicherung bei gestopptem Node-RED und die manuelle Zuordnung zum richtigen Node erforderlich. Die [README](../README.md#queues-created-by-a-previous-build) beschreibt das Vorgehen.
- Die zusätzliche Prüfung der Nachrichtenstruktur kostet CPU-Zeit. Ein Array mit 100.000 Ganzzahlen benötigte auf Node.js 26.12.1 im lokalen Median 10,25 ms zum Serialisieren, am Ausgangscommit 0,93 ms. Beide Datensätze belegten 391.767 Bytes. Die Messung betrifft die Serialisierung einer einzelnen Nachricht.

## Veröffentlichungsentscheidung

Alle 15 Befunde sind lokal behoben. Der Kandidat kann in die plattformübergreifende CI. Für die Veröffentlichung stehen drei Prüfungen aus.

1. CI am korrigierten Commit auf Linux, Windows und macOS einschließlich Node.js 22.0.0 und des regulären E2E-Laufs über TCP.
2. Sichtkontrolle der beiden Editordialoge und Hilfen im Browser. Der lokale Chromium-Prozess endete vor der Anzeige.
3. Live-Abfrage der Versionsbelegung auf npm und offizieller Flow-Library-Check mit `node-red-dev validate`. Die Registry war hier per DNS nicht erreichbar. Für den Validator war auch keine Offline-Kopie verfügbar.

Commit und Push für die CI benötigen eine eigene Freigabe. Tag und Veröffentlichung folgen dem [Release-Leitfaden](RELEASING.md).
