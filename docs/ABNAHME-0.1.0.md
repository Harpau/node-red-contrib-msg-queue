# Lokale Abnahme für Version 0.1.0

Geprüft wurde der lokale Arbeitsbaum auf Basis von `ebf679f`. Die Nummern entsprechen dem [freigegebenen Behebungsplan](BEHEBUNGSPLAN.md).

Die Abschnitte bis „Gegenproben und Auswirkungen“ halten den Stand der lokalen Abnahme fest. Die Abschnitte ab „Release-Prüfungen“ kamen am 9. Dezember 2026 hinzu. Sie beziehen sich auf den Commit `b31f95f` mit den Korrekturen und auf den Release-Commit.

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

Dieser Kandidat entspricht dem Commit `b31f95f`. Zur Veröffentlichung bestimmt ist das [endgültige Archiv](#endgültiges-archiv) des Release-Commits.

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

## Release-Prüfungen

Die drei zunächst offenen Prüfungen sind abgeschlossen. Sie liefen am 7. Dezember 2026 gegen den Commit `b31f95f`. Dessen Archiv ist bytegleich mit dem oben genannten Kandidaten.

### CI am korrigierten Commit

Der [CI-Lauf 47922336280](https://github.com/Harpau/node-red-contrib-msg-queue/actions/runs/47922336280) zum Entwurfs-PR war in allen neun Jobs erfolgreich. Die drei Integrationsjobs liefen über TCP und prüften das Archiv mit der SHA-1 `5cd44edba51b7702b9dd7fb1dfce0885312df6f6`.

| Job | Ergebnis |
|---|---|
| Unit-Tests unter Linux mit Node.js 22.0.0, 22, 24 und 26 | je 140 bestanden |
| Unit-Tests unter macOS mit Node.js 24 | 140 bestanden |
| Unit-Tests unter Windows mit Node.js 24 | 136 bestanden, 4 übersprungen |
| Integrationstests mit Node-RED 4.0.0 auf Node.js 22.0.0 | 23 bestanden |
| Integrationstests mit Node-RED 4.1.18 auf Node.js 24.22.3 | 23 bestanden |
| Integrationstests mit Node-RED 5.0.10 auf Node.js 26.13.1 | 23 bestanden |

Die vier unter Windows übersprungenen Tests betreffen den `fsync` von Verzeichnissen, den es dort nicht gibt. Zusätzlich lief `npm run test:e2e` unverändert über TCP unter macOS mit Node-RED 5.0.7 und Node.js 26.12.1. Alle 23 Tests bestanden. Einen Lauf mit Node-RED unter Windows gibt es nicht.

### Sichtkontrolle des Editors

Der Kandidat wurde aus dem Archiv in ein leeres Benutzerverzeichnis installiert und im Browser geprüft. Die Prüfung lief mit Node-RED 5.0.7 auf Node.js 26.12.1 unter macOS und mit Node-RED 4.0.0 auf Node.js 22.0.0 in einem Linux-Container.

- Beide Dialoge ließen sich in beiden Versionen per Maus öffnen, ändern und speichern. Der anschließende Deploy war erfolgreich. Die Browserkonsole blieb ohne Fehler.
- Die Auswahl im Steuerungs-Node nennt auf einem Flow-Tab die Queues aller Tabs, fremde mit dem Namen ihres Flows. Eine Queue aus einem Subflow nennt sie dort nicht. Im Subflow kommt die Queue desselben Subflows hinzu.
- Ein fehlendes Ziel, ein Debug-Node als Ziel, eine Queue in einem fremden Subflow und ein leeres Ziel tragen das Warndreieck. Die Rückfrage beim Deploy nennt genau diese vier Nodes. Für die ersten drei zeigt der Dialog den Eintrag „ungültiges Queue-Ziel“ mit der ID.
- Die Hilfen beider Nodes sind unter Node-RED 5.0.7 auf Deutsch und Englisch vollständig und richtig gegliedert. Unter Node-RED 4.0.0 wurden Überschriften, Eigenschaften und Textlänge abgeglichen.

Zwei Grenzen des Editors sind dabei aufgefallen. Sie bleiben in 0.1.0 bestehen.

- Wird eine Queue gelöscht, behalten ihre Steuerungs-Nodes bis zum Neuladen des Editors Beschriftung und Gültigkeit. Die Rückfrage beim Deploy nennt sie nicht. Erst die Laufzeit meldet danach am Steuerungs-Node den Status „queue not found“.
- Der Dialog des Queue-Nodes führt unter „Steuerung“ auch einen Steuerungs-Node auf, der die Queue nicht erreichen kann.

### npm-Registry und Flow Library

- `npm view @compeso/node-red-contrib-msg-queue dist-tags versions --json --prefer-online` antwortete am 7. Dezember 2026 um 21:48 UTC mit `E404 Not Found`. Die Registry war erreichbar. Ein Abruf ohne Anmeldung lieferte HTTP 404, ebenso am 9. Dezember 2026. Version 0.1.0 ist damit frei.
- Die Flow Library führt das Paket nicht. Im Katalog vom 7. Dezember 2026 verwendet kein anderes Paket die Typnamen `msg-queue` und `msg-queue control`.
- `npx node-red-dev validate` in Version 0.1.6 endete für `b31f95f` und für den Stand des Release-Commits mit Exit-Code 0. Alle Prüfpunkte waren erfüllt. Die Warnung P06 für Node-RED 1.3.7, 2.2.3 und 3.1.15 folgt aus der Mindestversion 4.0.0.

### Upgrade vom Stand `ebf679f`

Ein Node-RED 5.0.7 lief zuerst mit dem Archiv aus `ebf679f` und danach mit dem Kandidaten. Vor dem Wechsel enthielt jede Queue drei Nachrichten im Journalformat 1.

- Auf einem Dateisystem ohne Unterscheidung von Groß- und Kleinschreibung (APFS) stufte der Kandidat das Verzeichnis einer von Node-RED erzeugten ID als mehrdeutig ein. Der Node meldete den alten und den neuen Pfad, blieb ohne Speicher und wies Eingänge mit einem Fehler ab. Die Dateien blieben bytegleich. Nach dem Verschieben an den gemeldeten Pfad kamen die drei Nachrichten in Reihenfolge und ohne Wiederholung.
- Unter Linux übernahm der Kandidat dasselbe Verzeichnis ohne Eingriff. Das galt auf beiden Systemen auch für eine ID ohne Buchstaben.
- Das Verzeichnis `linie_A` der ID `linie A` verlangte auf beiden Systemen die manuelle Zuordnung.
- Beim ersten Start legte der Kandidat ein Segment im Format 2 an. Der Stand `ebf679f` lehnt dieses Format ab. Zurück führt deshalb nur eine Sicherung.

## Endgültiges Archiv

Der Release-Commit setzt das Datum im Changelog und ergänzt in der README die Ableitung des Verzeichnisnamens aus der Node-ID. Außerdem passt er `AGENTS.md` und diesen Bericht an. Veröffentlicht wird das Archiv aus diesem Commit.

| Merkmal | Wert |
|---|---|
| Dateien | 24, dieselben Pfade wie im Kandidaten |
| Größe | 34.591 Bytes |
| SHA-1 laut npm | `d35ff9a5e052774fdbec26c822e4300a337aae61` |
| SHA-256 des Archivs | `b3b618d59bea768b86a81f064d49260782a9e355aa97f56d655ace3955982bc4` |
| Integrität laut npm | `sha512-O7iIU1EsdK6xMusbthVmXIUYNx/XBEVAYtcCn94Ce3/of6H0/0s/h+yiiMtZ5TlEkQkhfAaT7JDg2GOmGRGr/g==` |

Gegenüber dem Kandidaten unterscheiden sich nur `CHANGELOG.md` im Datum und `README.md` in 17 ergänzten Zeilen. Die übrigen 22 Dateien sind bytegleich, darunter alle Dateien unter `lib/`, `nodes/` und `examples/`. Ein zweiter Packlauf erzeugte ein bytegleiches Archiv.

Auf dem Stand des Release-Commits bestanden unter macOS mit Node.js 26.12.1 alle 141 Unit-Tests. Mit Node-RED 5.0.7 bestanden die 23 Integrationstests am Archiv mit der oben genannten SHA-1. Unter Linux mit Node.js 22.0.0 bestanden ebenfalls 141 Unit-Tests. Der zusätzliche Test führt den Befehl aus der README aus und vergleicht dessen Ausgabe mit dem Verzeichnisnamen, den eine Queue verwendet.

## Veröffentlichungsentscheidung

Alle 15 Befunde sind behoben. Die drei Release-Prüfungen sind ohne Blocker abgeschlossen. Die Veröffentlichung wird empfohlen.

Voraussetzung für Tag und Veröffentlichung ist ein grüner CI-Lauf am Release-Commit. Die Integrationsjobs müssen dabei die oben genannte SHA-1 des endgültigen Archivs ausweisen. Merge, Tag, npm-Publish, GitHub-Release und der Eintrag in der Flow Library sind einzelne Freigabeschritte nach dem [Release-Leitfaden](RELEASING.md).

Eine Installation des Stands `ebf679f` braucht nach der Veröffentlichung das beschriebene Upgrade. Dazu Node-RED anhalten, die Queue-Verzeichnisse sichern und das Paket aus der Registry neu installieren. Mehrdeutige Verzeichnisse sind nach der [README](../README.md#queues-created-by-a-previous-build) zuzuordnen. Beide Stände tragen die Versionsnummer 0.1.0. Der Palette-Manager bietet deshalb kein Update an.

Die beiden Grenzen des Editors aus der Sichtkontrolle sind für eine spätere Version vorgemerkt.
