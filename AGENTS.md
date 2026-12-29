# AGENTS.md

## Einstieg fuer neue Chats

- README.md beschreibt das oeffentliche Verhalten und die Zusagen an Nutzer,
  [docs/STORAGE.md](docs/STORAGE.md) die Einzelheiten des Speichers; diese
  Datei beschreibt Aufbau, Invarianten und Arbeitsregeln.
- Die README erscheint auch auf npm und in der Flow Library. Beide zeigen sie
  ohne das Repository, und `docs` gehoert nicht zum Paket: Links und Bilder
  brauchen absolute Adressen; ein Test prueft das. Das Bild
  `docs/images/basics.png` zeigt den Anfang des Beispiels `01-basics` und wird
  vom Branch `main` geladen.
- [docs/ABNAHME-0.1.0.md](docs/ABNAHME-0.1.0.md) haelt die Abnahme von 0.1.0
  fest: die 15 Befunde der Revision mit Korrektur und Testnachweis, die
  Release-Pruefungen und das gepruefte Archiv.
  [docs/BEHEBUNGSPLAN.md](docs/BEHEBUNGSPLAN.md) ist der zugehoerige,
  umgesetzte Plan. Beide sind datierte Momentaufnahmen, keine offenen Aufgaben.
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
- Gespeicherte Nachrichten verlassen den Node ueber eine geplante
  Ausgaberoutine, hoechstens eine pro Durchlauf der Event-Loop. Das gilt auch,
  wenn mehrere Steuerbefehle zusammen eintreffen: Ein Steuerbefehl setzt nur
  die Anzahl und gibt selbst nichts aus.
- Laesst sich der Ausgabezustand nicht schreiben, pausiert die Ausgabe vor der
  betroffenen Nachricht. Ein neuer positiver Steuerbefehl setzt sie fort,
  ebenso ein erfolgreich gespeicherter Eingang, solange noch eine Anzahl offen
  ist.
- Nachrichten und Ausgabe-Anzahl ueberstehen Deploy, Neustart von Node-RED,
  Neustart des Rechners und einen Absturz des Node-RED-Prozesses.

### msg-queue control

- Ein Eingang, kein Ausgang. Verweist ueber die Eigenschaft `queue` auf die
  Node-ID einer Queue. Beliebig viele Steuerungs-Nodes je Queue.
- `msg.payload` setzt die Ausgabe-Anzahl und ersetzt den Rest der bisherigen;
  0 stoppt. Gueltig ist eine ganze Zahl von 0 bis `Number.MAX_SAFE_INTEGER`
  oder ein String, der nur aus Ziffern besteht und in diesem Bereich liegt
  (`"008"` ist 8). Leerraum, auch ein Zeilenumbruch am Ende, macht den String
  ungueltig.
- `msg.reset` (Eigenschaft vorhanden, Wert egal) leert die Queue und setzt die
  Anzahl auf 0; `msg.payload` wird dann ignoriert.
- Mit einer festen Anzahl in den Einstellungen (`countType: "num"`, `count`)
  ist jede Nachricht der Befehl; ihr Inhalt zaehlt nicht, auch `msg.reset`
  nicht. Der Zweck sind Rueckkopplungen, in denen eine verarbeitete Nachricht
  zufaellig `reset` tragen kann. Fehlt `countType` (Flows bis 0.1.1), gilt
  `msg.payload`.
- Die Einstellung `mode` legt fest, was die Anzahl bewirkt: `"set"` ersetzt den
  Rest, `"add"` zaehlt sie dazu (`addReleaseCount`), damit Anforderungen
  mehrerer Verarbeiter nicht verloren gehen. Beim Dazuzaehlen aendert 0 nichts,
  und die Summe endet bei `Number.MAX_SAFE_INTEGER`. Fehlt `mode` (Flows bis
  0.3.0), gilt `"set"`. `msg.reset` wirkt in beiden Faellen gleich.
- Eine ungueltige Eingabe, ein fehlendes Ziel und ein abgewiesener
  Schreibzugriff sind Fehler ueber `done(err)` (fuer `catch`-Nodes) und lassen
  die Queue unveraendert.

Diese Semantik ist mit dem Benutzer abgestimmt. Nicht ohne Auftrag aendern.

## Aufbau

- `nodes/msg-queue.js`: Node-Logik (Durchleiten, geplante Ausgabe, Status,
  Abschluss, Aufraeumen beim Loeschen).
- `nodes/msg-queue-control.js`: Steuerungs-Node; ruft `setReleaseCount`,
  `addReleaseCount` und `resetQueue` des Queue-Nodes auf.
- `lib/journal.js`: persistenter Speicher (Segmentdateien, Wiederherstellung).
  Das Dateiformat steht im Kopfkommentar. `changeState` bindet Entnahme und
  Ausgabe-Anzahl an den geschriebenen State-Datensatz.
- `lib/codec.js`: Bereinigung und Serialisierung der Nachrichten (V8-Format,
  Codec 1 und 2).
- `lib/lock.js`: Sperre eines Queue-Verzeichnisses gegen einen zweiten
  Prozess.
- `lib/queue-directory.js`: Verzeichnisname einer Queue und Umgang mit
  Verzeichnissen nach dem frueheren Namensschema.
- `lib/flows-started.js`: ein gemeinsamer Listener je Node-Typ fuer
  `flows:started`. `RED.events` gehoert der ganzen Laufzeit und behaelt das
  Node.js-Limit von zehn Listenern je Ereignis; ein Listener je Node loest ab
  dem elften eine Warnung aus.
- `lib/crc32.js`: CRC-32, nutzt `zlib.crc32`, wo vorhanden.
- `nodes/*.html`, `nodes/locales/{en-US,de}`: Editor, Hilfetexte, Texte.
- `test/*.test.js`: Unit-Tests ohne Node-RED. `journal-io` injiziert
  fsync-Fehler an Dateien und Verzeichnissen ueber eine Dateisystem-Attrappe
  und prueft Wiederherstellung und Formatversionen, `identity` prueft
  Verzeichnisse und Lebenszyklus, `upgrade` den Lesepfad fuer Format 1 und
  eine Nachricht, die groesser ist als ein Segment, `lock` die Sperre gegen
  einen echten zweiten Prozess, `disk-full` den vollen Datentraeger,
  `embedded` Nachrichten, deren Inhalt wie Datensaetze des Speichers aussieht,
  `handover` die Uebergabe an den Nachfolger beim Deploy.
  `test/support.js` enthaelt die Laufzeit-Attrappe und `smallDisk`, einen
  Datentraeger mit begrenzter Groesse.
- `e2e/run.js`: End-to-End-Test gegen ein echtes Node-RED.
  `e2e/regressions.js`: Szenarien zu Befunden der Revision (importierte Flows
  mit aehnlichen IDs, Function-Node, Beispiel-Flow).
  `e2e/dev.js`: lokales Node-RED zum Ausprobieren (`npm run dev`).

## Invarianten des Speichers

Diese Punkte tragen die Zusagen aus README und docs/STORAGE.md. Aenderungen
daran brauchen einen Test, der den Fehlerfall zeigt.

- Jede Aenderung wird als Datensatz angehaengt und synchron an das
  Betriebssystem uebergeben (`writevSync`), bevor der Node weiterarbeitet.
  Deshalb verliert ein Absturz des Node-RED-Prozesses nichts.
- Entnahme, Aenderung der Ausgabe-Anzahl, Direktdurchleitung und Reset gelten
  erst, wenn ihr State-Datensatz (`head`, `next`, `remaining`) geschrieben ist
  (`Journal.changeState`). Der Node sendet eine Nachricht erst danach; deshalb
  wird sie nach einem Neustart nicht erneut gesendet. Wird das Schreiben
  abgewiesen, stellt das Journal Leseposition, Laenge und Anzahl wieder her,
  und der Node sendet nichts und meldet den Fehler.
- `fsync` laeuft asynchron und gebuendelt, standardmaessig 100 ms nach der
  ersten ungesicherten Aenderung. `done()` einer gespeicherten Nachricht wird
  erst danach aufgerufen. Jeder wartende Eingang wird genau einmal
  abgeschlossen: mit Erfolg, sobald sein Schreibstand gesichert ist, sonst mit
  dem Fehler. Schreibvorgaenge, die waehrend eines fehlgeschlagenen fsync
  hinzukamen, erhalten einen eigenen Versuch. Nicht auf "fsync nach jedem
  Schreiben ohne Pause" umstellen: Auf macOS und Windows blockiert ein
  Schreibzugriff, der die Datei vergroessert, solange ein fsync auf derselben
  Datei laeuft.
- Neue Verzeichnisse und der Name einer neuen Segmentdatei werden auf POSIX
  per fsync des Verzeichnisses gesichert, der Name eines Segments, bevor sein
  erster Datensatz geschrieben wird. Fehler dabei werden gemeldet, nicht
  uebergangen. Unter Windows bietet Node.js dafuer keinen Weg;
  docs/STORAGE.md nennt die Folge. Ebenso arbeitet die Queue auf
  Dateisystemen, die ein Verzeichnis nicht sichern koennen (`NO_DIRECTORY_OPEN`,
  `NO_DIRECTORY_FSYNC`), mit einer Warnung je Start. Nur Fehlercodes aufnehmen,
  die "nicht unterstuetzt" bedeuten: `EIO` ist und bleibt ein Schreibfehler.
- Ein Deploy liest den Bestand nicht erneut: Ein geschlossenes Journal
  hinterlaesst in `handover`, was es ueber seine Dateien weiss, und der Node
  gibt es dem Nachfolger im selben Prozess (`handovers`). Der Nachfolger prueft
  unter der Sperre Nummer, Inode, Groesse, `mtime` und `ctime` jeder Datei; bei
  der kleinsten Abweichung liest er alles. Aufgenommen wird der Stand, bevor
  die Sperre faellt. Nach einem Fehler beim Schliessen und solange ein
  Reservesegment dabei ist, gibt es keine Uebergabe.
- Nachrichten koennen vertrauliche Daten enthalten. Neue Verzeichnisse
  entstehen mit Modus 700, Segmentdateien und `undecodable-*.bin` mit 600. Die
  Rechte vorhandener Verzeichnisse und Dateien aendert der Node nicht, damit
  Vorgaben eines Administrators erhalten bleiben; Queues aus 0.1.1 und
  frueher behalten deshalb ihre alten Rechte (README nennt den Befehl).
- Jede Segmentdatei beginnt mit einem State-Datensatz. Aeltere Segmente werden
  erst geloescht, wenn der State, der ihre Nachrichten als ausgegeben vermerkt,
  per fsync gesichert ist.
- Laesst sich nach einem gescheiterten Segmentwechsel die angefangene Datei
  nicht sicher entfernen, sperrt sich das Journal bis zum erneuten Oeffnen der
  Queue (`_blockedError`): Spaetere Eintraege im alten Segment koennten nach
  einem Neustart sonst verdeckt sein.
- Ein voller Datentraeger darf Ausgabe und Reset nicht verhindern. Jeder
  Schreibzugriff, der die Queue leert, laeuft ueber `_withReserve`: Bei ENOSPC
  oder EDQUOT wird eine Reservedatei (`reserve-1`, `reserve-2`) an Ort und
  Stelle ueberschrieben und zum naechsten Segment umbenannt; ist sie voll,
  folgt die andere, und die erste kehrt in die Reserve zurueck. Die Reserve
  nie loeschen, um Platz zu schaffen: Den nimmt sich sofort das Programm, das
  den Datentraeger fuellt. Ein solches Segment (`reserved`) enthaelt nur
  State-Datensaetze und endet mit Nullen. `enqueue` vervollstaendigt zuerst
  die Reserve und weist die Nachricht ab, wenn das nicht geht. `disk-full`
  prueft das auch auf einem Datentraeger, auf dem nie etwas frei wird
  (`greedy`).
- Eine Sperre darf eine Queue nie faelschlich geschlossen halten, auch nicht
  nach `kill -9`, Stromausfall oder in einem Container mit immer gleicher
  Prozess-ID. `lib/lock.js` verlaesst sich deshalb nur auf Angaben des
  Betriebssystems: exklusives Oeffnen auf macOS, BSD und Windows; auf Linux
  Prozess-ID, Boot-ID und Startzeit aus `/proc` sowie die Inode der
  Sperrdatei. Alle anderen Fehler beim Sperren fuehren zum Betrieb ohne Sperre.
  Ist die Queue belegt, versucht es der Node alle fuenf Sekunden erneut.
- Zum Lesen einer Queue genuegen die `.mqj`-Dateien. `lock`, `queue.json` und
  die Reserve sind Hilfsdateien; Fehler bei ihnen halten die Queue nicht auf.
- Sequenznummern steigen ueber die gesamte Lebensdauer einer Queue und werden
  nie wiederverwendet (`next` im State-Datensatz).
- Jeder Datensatz hat eine CRC-32. Ein unvollstaendiger Datensatz am Ende der
  neuesten Datei wird beim Start abgeschnitten; Schaeden an anderer Stelle,
  auch ein zu kurzes aelteres Segment, werden uebersprungen und als Fehler
  gemeldet.
- Beim Oeffnen werden zuerst alle Segmente nur gelesen und ihre
  Formatversionen geprueft. Erst danach wird abgeschnitten, entfernt oder
  geschrieben. Eine unbekannte Version wird abgelehnt, ohne Dateien zu
  veraendern.
- Die Startmarke eines Datensatzes (`RECORD_MAGIC`) steht auf dem Datentraeger
  nur am Anfang eines Datensatzes. Nach einem Schaden sucht der Leser nach der
  naechsten Marke; stuende sie im Inhalt einer Nachricht, koennte ein Absender
  dort fertige Datensaetze ablegen. `encodeMessage` maskiert deshalb einen
  Inhalt, der sie enthielte (Flag im Datensatzkopf, vier Zufallsbyte, XOR),
  und prueft auch Laenge und Pruefsumme davor. State-Datensaetze werden nie
  maskiert: Ihr Inhalt stammt nur vom Journal, und der Leser hebt bei ihnen
  keine Maske auf. `embedded` prueft das an jeder Stelle eines solchen
  Datensatzes. Bewusst kein Zufallswert je Segment in der Pruefsumme: Er
  stuende im Dateikopf, und ein beschaedigter Kopf machte dann das ganze
  Segment unlesbar.
- `FORMAT_VERSION` ist 3, geschrieben wird aber immer die niedrigste Version,
  die den Inhalt des Segments beschreibt: 2, und 3 nur fuer ein Segment mit
  einer maskierten Nachricht; vor ihr beginnt deshalb ein neues Segment. Eine
  leere Queue kehrt beim Schliessen zu Version 2 zurueck. So kann eine
  fruehere Version des Pakets fast immer uebernehmen; kann sie es nicht,
  lehnt sie ab, ohne etwas zu veraendern (docs/STORAGE.md).
- Format 1 (Stand `ebf679f`) wird gelesen; beim ersten Oeffnen eines solchen
  Journals beginnt ein neues Segment im Format 2, bevor etwas Neues geschrieben
  wird. `ebf679f` selbst liest Format 2 nicht, der Rueckweg dorthin fuehrt nur
  ueber eine Sicherung. Aenderungen am Dateiformat erhoehen `FORMAT_VERSION`
  und brauchen einen Lesepfad fuer vorhandene Daten.
- Nachrichten werden vor dem Speichern immer bereinigt und kopiert, ohne
  Schnellpfad. Gewoehnliche Objekte werden an ihren eigenen aufzaehlbaren
  Schluesseln kopiert, nicht am Prototyp erkannt: Objekte aus dem
  JavaScript-Kontext eines Function-Nodes haben einen anderen
  `Object.prototype`. Ein Objekt, dessen Inhalt vollstaendig entfernt wurde,
  entfaellt als Ganzes, damit etwa `msg.res` nicht als leeres Objekt
  zurueckkommt; die Nachricht selbst, Arrays, Maps und Sets bleiben. Codec 1 ist ein V8-Wert, Codec 2 fuehrt zusaetzlich die
  eigenen Felder von Error-Objekten im selben Objektgraphen.
- Gelesene Nutzdaten werden kopiert: `v8.deserialize` liefert Buffer, die auf
  den Eingabepuffer zeigen.
- Der Queue-Node gibt pro Durchlauf der Event-Loop eine Nachricht aus
  (`DRAIN_BATCH`), immer ueber `scheduleDrain`. Ein groesserer Wert
  vergroessert die Zahl der Nachrichten, die bei einem Absturz unterwegs
  verloren gehen koennen.
- Der Verzeichnisname einer Queue ist `~` gefolgt vom SHA-256 ueber die
  Node-ID in UTF-16LE (`queueDirectory`). docs/STORAGE.md nennt die Regel mit
  einem Beispiel; ein Test haelt beides zusammen.
- Ein Verzeichnis nach dem Schema von `ebf679f` (bereinigte Node-ID) wird nur
  weiterverwendet, wenn sein Name die ID eindeutig bestimmt. Bei `_` im Namen,
  auf einem Dateisystem ohne Unterscheidung von Gross- und Kleinschreibung
  (dort bei fast jeder ID), bei einem Alias mit Punkt am Ende oder wenn altes
  und neues Verzeichnis nebeneinander bestehen, oeffnet der Node nichts,
  meldet beide Pfade und bleibt ohne Speicher. Die Pruefung liest nur. Die
  manuelle Zuordnung steht in docs/STORAGE.md.
- Die Journaldateien einer Queue werden nur entfernt, wenn der Node aus der
  Flow-Konfiguration geloescht wurde und keine Nachricht mehr gespeichert ist;
  eine offene Ausgabe-Anzahl haelt sie dann nicht. Enthaelt die geloeschte
  Queue noch Nachrichten, bleiben sie liegen und eine Warnung nennt das
  Verzeichnis. Node-RED meldet auch deaktivierte Nodes als "removed" und
  laesst das Flag fuer Nodes in Subflow-Instanzen weg; der Node prueft deshalb
  die Konfiguration selbst, bei Subflows die ganze Kette aus Vorlagen-Node und
  Instanzen. Fremde Dateien im Verzeichnis bleiben erhalten.

## Editor

- Der Steuerungs-Node deklariert `queue` mit `type: "msg-queue"`. Dadurch
  haengt der Editor die Referenz beim Kopieren und Importieren um. Gueltig ist
  nur ein vorhandener `msg-queue`-Node auf einem Flow-Tab oder im selben
  Subflow (`canAddress`); dieselbe Regel gilt fuer die Auswahlliste, die
  `validate`-Funktion und das Label.
- Das Auswahlfeld heisst absichtlich nicht `node-input-queue`: Mit dieser ID
  behandelt der Editor die Eigenschaft beim Speichern wie einen
  Konfigurations-Node und scheitert. Der Wert wird in `oneditsave` gesetzt.
- Der Editor prueft einen Node nur beim Laden und beim Speichern seines
  Dialogs, und die Rueckfrage beim Deploy liest nur dieses Ergebnis. Der
  Steuerungs-Node meldet sich deshalb in `onpaletteadd` fuer `nodes:add`,
  `nodes:remove` und `nodes:change` an (`onpaletteremove` meldet ab). Nach
  einem Ereignis zu einem Queue- oder Steuerungs-Node prueft er alle
  Steuerungs-Nodes einmal gebuendelt neu (`RED.editor.validateNode`) und
  laesst sie neu zeichnen. So folgen Marker, Label und Deploy-Rueckfrage
  sofort, wenn eine Queue geloescht, wiederhergestellt, importiert,
  umbenannt oder in einen Subflow verschoben wird.
- Waehrend der Dialog eines Steuerungs-Nodes offen ist, kennt nur das Feld
  `node-input-countType` die gewaehlte Art der Anzahl. Die `validate`-Funktion
  von `count` fragt es deshalb fuer genau diesen Node (`editing`) und sonst die
  gespeicherte Eigenschaft: `onpaletteadd` prueft auch dann alle
  Steuerungs-Nodes, wenn ein Dialog offen ist.
- Die Liste "Steuerung" im Dialog des Queue-Nodes fragt die
  `validate`-Funktion des Steuerungs-Typs und nennt nur Steuerungs-Nodes, die
  die Queue erreichen. Die Regel `canAddress` steht damit an einer Stelle.
- Ob eine Subflow-Instanz den Marker zeigt, wenn ein Node in ihrem Subflow
  ungueltig wird, entscheidet Node-RED selbst: 5.0.10 zeigt ihn, 4.0.0 und
  5.0.7 zeigen ihn nicht. Der Steuerungs-Node im Subflow zeigt ihn immer, und
  die Deploy-Rueckfrage nennt ihn.
- Node-RED 5.0.10 schreibt beim Umwandeln einer Auswahl in einen Subflow eine
  Warnung zu `nodes:validate` in die Browser-Konsole, auch wenn kein Node
  dieses Pakets beteiligt ist. Sie stammt nicht aus diesem Paket.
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
  `NODE_RED_DIR`. Der Test nennt die SHA-1 des gepackten Archivs als
  Diagnosezeile; damit laesst sich belegen, welches Archiv geprueft wurde.
- Die CI (`.github/workflows/ci.yml`) fuehrt die Unit-Tests auf Node.js
  22.0.0, 22, 24 und 26 unter Linux sowie auf Windows und macOS aus, und den
  End-to-End-Test mit Node-RED 4.0.0, 4.x und der neuesten Version. Unter
  Windows werden 18 Tests uebersprungen: 14 zum fsync von Verzeichnissen,
  zwei zu Zugriffsrechten, einer zur Kopie einer laufenden Queue und einer zum
  Warten bei einem frueheren Verzeichnisnamen.
- `npm run test:coverage` misst, welchen Teil von `lib` und `nodes` die
  Unit-Tests ausfuehren, und scheitert unterhalb der Grenzen im Skript. Die CI
  fuehrt es einmal aus (Linux, Node.js 26). `lib/lock.js` erreicht je System nur
  seinen eigenen Zweig.
- `.gitattributes` legt LF fest, damit das Paket auf jedem System gleich gepackt
  wird; ein Test prueft die ausgelieferten Dateien.
- Ein Test schliesst seine Queue, bevor `tempDir` das Verzeichnis entfernt:
  Windows loescht die Sperrdatei einer offenen Queue nicht. `t.after` laeuft in
  der Reihenfolge der Anmeldung, also erst nach dem Aufraeumen von `tempDir`.
- Ein echter fsync dauert auf macOS etwa 20 ms. Tests, die eine Queue oft
  oeffnen, verwenden deshalb `fastFs` aus `test/support.js`. Abstuerze werden
  durch Kopieren oder Abschneiden der Dateien simuliert, nicht durch
  ausgelassene fsyncs.
- `test/fixtures/journal-v1.mqj` wurde mit `ebf679f` erzeugt und belegt den
  Lesepfad fuer Format 1. Nicht neu erzeugen.
- Tests muessen pruefen, was sie behaupten. Bei Aenderungen am Speicher den
  Fehler probeweise einbauen und sehen, dass ein Test rot wird.

## Nicht-Ziele

- Keine Prioritaeten, kein Ablauf von Nachrichten, keine Groessenbegrenzung.
- Keine Bestaetigungen (Acks) nachgelagerter Nodes.
- Keine gemeinsame Nutzung einer Queue durch mehrere Node-RED-Instanzen.
- Kein npm publish, kein Push, kein Release und keine Veroeffentlichung auf
  flows.nodered.org ohne ausdrueckliche menschliche Freigabe.
