# Behebungsplan für Version 0.1.0

**Zur lokalen Umsetzung freigegeben.** Ausgangspunkt ist Commit `ebf679f`. Der Plan umfasst alle 15 Befunde der Revision. Ziel ist ein lokal geprüfter Release-Kandidat mit einem Abnahmebericht. Die Veröffentlichung ist eine eigene Entscheidung.

## 1. Journal bei Schreibfehlern und Abstürzen konsistent halten

In `lib/journal.js` und `nodes/msg-queue.js` bekommt jede Änderung einen eindeutigen Zeitpunkt, ab dem sie gilt. Der Ausgabezustand muss vor dem Senden vollständig an das Betriebssystem geschrieben sein. Speicherbestätigungen über `done()` müssen zum richtigen, per `fsync` gesicherten Schreibstand gehören. Die gebündelte Synchronisierung mit standardmäßig 100 ms bleibt Teil des Entwurfs.

| Befund | Änderung und Abnahme |
|---|---|
| 1. Doppelte Ausgabe oder erfolgreicher Steuerbefehl trotz Schreibfehler | Entnahme, Zähleränderung, Direktdurchleitung und Reset jeweils an den erfolgreichen State-Eintrag binden. Leseposition, FIFO-Länge und Restzähler müssen im Betrieb und nach Wiederöffnen übereinstimmen. Den bestehenden ENOSPC-Test korrigieren. Mit gespeicherten Nachrichten A/B Schreibfehler gezielt an jeder dieser Stellen sowie beim Segmentwechsel auslösen. Eine Kopie vor dem Schließen wieder öffnen. A darf nach erfolgreicher Ausgabe kein zweites Mal erscheinen. Bei abgewiesenem Schreiben muss ein neuer Versuch mit dem letzten gültigen Zustand weiterarbeiten. |
| 5. Ausstehendes `done()` nach fehlgeschlagenem `fsync` | Jeden wartenden Eingang genau einmal abschließen. Während des laufenden `fsync` für A kommt B an, anschließend wird ein `EIO` ausgelöst. Auch ohne dritten Eingang erhält B einen Fehler oder eine Bestätigung nach erfolgreicher eigener Synchronisierung. Schließen und Rotation während eines laufenden `fsync` mitprüfen. |
| 6. Erfolgsbestätigung trotz ungesichertem Verzeichnis | Bei Neuanlage und Rotation auch die erforderlichen Verzeichniseinträge sichern. Echte I/O-Fehler melden und die Löschung älterer Segmente an den gesicherten Zustand binden. Fehler am Datei- und am Verzeichnis-`fsync` getrennt injizieren. Die plattformspezifischen Grenzen unter Windows berücksichtigen und dokumentieren. |
| 7. Stiller Verlust eines beschädigten mittleren Segments | Einen zu kurzen Kopf im älteren Segment als Schaden melden. Im Fall mit fünf Segmenten müssen 1, 3, 4 und 5 in Reihenfolge lesbar bleiben und der Fehler muss sichtbar sein. Die abgebrochene Anlage des letzten Segments separat prüfen. |
| 8. Dateien werden vor Ablehnung einer unbekannten Version verändert | Beim Öffnen zuerst die Formatversionen aller Segmente lesend prüfen. Erst danach reparieren oder aufräumen. Bei einer kurzen Datei vor einem Segment unbekannter Version müssen Dateiliste und sämtliche Dateiinhalte nach dem Abbruch identisch sein. |

Scheitert das Schreiben des Ausgabezustands, pausiert die betroffene Ausgabe. Ein fehlgeschlagener Steuerbefehl oder direkt durchzuleitender Eingang meldet den Fehler über `done(err)` an den Catch-Node. Der Test prüft den letzten erfolgreich geschriebenen Zustand. Ein späterer `fsync`-Fehler kann den tatsächlichen Plattenstand offenlassen. Hier ist die Fehlermeldung das Abnahmekriterium. Alte Segmente dürfen erst nach Sicherung des maßgeblichen Ausgabezustands entfernt werden.

## 2. Queue-Identität und Lebenszyklus absichern

| Befund | Änderung und Abnahme |
|---|---|
| 2. Verschiedene Node-IDs teilen ein Journal | Neue Queues erhalten einen auf allen unterstützten Dateisystemen eindeutigen, pfadsicheren Verzeichnisnamen. Eindeutig zuordenbare Bestände weiterverwenden. Bei einem mehrdeutigen Altbestand vor dem Öffnen anhalten, den Pfad melden und die manuelle Zuordnung dokumentieren. Eine einzelne aktuell konfigurierte ID genügt bei einem historisch mehrdeutigen Namen nicht als Eigentumsnachweis. Mit `linie A` und `linie_A` sowie IDs mit unterschiedlicher Großschreibung getrennte Ausgänge vor und nach Deploy und Neustart prüfen. Einen vorhandenen Bestand aus dem Ausgangscommit und einen Konflikt mit unveränderten Dateien abdecken. |
| 11. Fehlende Warnung beim Löschen einer Subflow-Instanz | Beim Schließen die konkrete Instanz identifizieren. Eine Instanz mit wartender Nachricht löschen, während eine zweite Instanz und die Vorlage bestehen bleiben. Die Daten bleiben erhalten und die Warnung nennt genau das betroffene Verzeichnis. |
| 12. Leere gelöschte Queue hinterlässt ein Journal | Zwei Fälle mit null Nachrichten und Restzähler 2 prüfen. Nach tatsächlicher Löschung ist das Queue-Journal entfernt. Nach Deaktivieren und Reaktivieren steht der Zähler wieder auf 2. Fremde Dateien oder zur Diagnose gesicherte Nachrichten bleiben erhalten. |

## 3. Ausgabe und Steuerung korrigieren

| Befund | Änderung und Abnahme |
|---|---|
| 4. Freigabebefehle umgehen die Begrenzung pro Event-Loop-Durchlauf | Alle Ausgaben aus dem gespeicherten Rückstand über dieselbe geplante Ausgaberoutine führen. Jeder Steuerbefehl ersetzt sofort den Restzähler. Im echten Node-RED 50 gespeicherte Nachrichten und 50 Freigaben zu je 1 prüfen. Treffen alle Befehle vor der nächsten Ausgabe ein, ist genau eine Freigabe offen. Zusätzlich je Durchlauf höchstens eine Entnahme, FIFO-Reihenfolge, sofortigen Stopp durch 0 und Wiederaufnahme nach Neustart prüfen. |
| 10. Leerraum wird bei einer Ziffernfolge akzeptiert | Den Parser an die abgestimmte Semantik anpassen. `"008"` setzt den Zähler auf 8. `" 8 "`, Tabulator und Zeilenumbruch werden mit `done(err)` abgewiesen und lassen die Queue unverändert. `msg.reset` hat weiterhin Vorrang. |

## 4. Nachrichteneigenschaften beim Speichern erhalten

| Befund | Änderung und Abnahme |
|---|---|
| 3. Nutzdaten einer Function-Node verschwinden zusammen mit einem Callback | Die Bereinigung in `lib/codec.js` muss gewöhnliche Objekte aus dem JavaScript-Kontext einer Function-Node erkennen. Im echten Flow sowohl ein neues Nachrichtenobjekt als auch einen verschachtelten Payload erzeugen. Nach Speichern, Neustart und Freigabe ist `payload.value` weiterhin 42. Die Warnung nennt ausschließlich `msg.payload.callback`. Typen, gemeinsame Referenzen und Zyklen im selben Pfad mitprüfen. |
| 14. Eigene Felder von Fehlerobjekten gehen verloren | Speicherbare eigene aufzählbare Datenfelder wie `Error.code` und `Error.syscall` erhalten. Nach dem Wiederöffnen sind Typ, Meldung und Feldwerte vorhanden, auch bei verschachtelten Fehlern. Falls sich dafür die Darstellung auf Platte ändert, die Formatversion gemäß Projektregel erhöhen und den bisherigen Lesepfad behalten. Der Test verwendet auch ein mit `ebf679f` erzeugtes Journal. Bereits früher verlorene Felder lassen sich nicht rekonstruieren. |

## 5. Beispiel, Editor und Dokumentation berichtigen

| Befund | Änderung und Abnahme |
|---|---|
| 9. Beispiel startet nach Neustart zwei Jobs gleichzeitig | Die bedingungslose Startfreigabe nach einer Sekunde entfernen. Im Beispiel erklären, wann der erste oder ein unterbrochener Joblauf manuell angestoßen wird. Im importierten Beispiel mit gespeichertem Restzähler 1 und zwei neuen Jobs darf der zweite erst nach Abschluss des ersten starten. Den manuellen Anlauf bei Restzähler 0 ebenfalls prüfen. |
| 13. Importierte Steuerungs-Nodes können ungültige Ziele haben | Auswahlliste und Validierung an dieselben Regeln für Typ und Erreichbarkeit binden. Im Editor gültige Queue-Ziele auf Flow-Tabs und im eigenen Subflow, einen Debug-Node, ein fehlendes Ziel und einen fremden Subflow prüfen. Beim Kopieren und Importieren eines gültigen Paares muss die Referenz auf die mitkopierte Queue zeigen. |
| 15. Die README beschreibt 8 MB als feste Obergrenze | 8 MiB als Zielgröße für die Segmentrotation dokumentieren. Ein einzelner größerer Datensatz bleibt zusammen. Mit einer 9-MiB-Nachricht Speichern und unveränderte Ausgabe nach Neustart prüfen. Betroffene Hilfetexte und Meldungen auf Deutsch und Englisch abgleichen. |

## 6. Abnahme und Übergabe

1. Für jeden Laufzeitfehler den gezielten Test zunächst am fehlerhaften Verhalten scheitern sehen. Bei Speicheränderungen zusätzlich durch probeweises Wiedereinbauen des Fehlers prüfen, dass der neue Test ihn erkennt. Abstürze mit Dateikopien vor `close()` und im Integrationstest mit einem tatsächlich beendeten Node-RED-Prozess prüfen.
2. Auf dem korrigierten Stand `npm ci`, `npm test`, `npm run test:e2e`, `npm audit`, `npm run pack:check` und `git diff --check` ausführen. Den E2E-Test mit dem gepackten npm-Artefakt durchführen, dessen Dateiliste, Version und Prüfsumme festhalten. Bestehende Mindestversionen und den Betrieb ohne Laufzeitabhängigkeiten beibehalten.
3. Beide Editordialoge, Referenzen, Beispiele und Hilfen in Deutsch und Englisch prüfen. Die npm-Versionsbelegung und `node-red-dev validate` online prüfen. Die Release-Notizen unter `unreleased` aktualisieren. Das Veröffentlichungsdatum gehört zur späteren Release-Vorbereitung.
4. Pro Befund das Ergebnis und den zugehörigen Nachweis liefern. Ein gesperrter Testport oder fehlender Netzzugriff wird als offene Prüfung ausgewiesen. Für die endgültige Release-Empfehlung zählt die CI-Matrix am korrigierten Commit mit Linux, Windows, macOS und den drei Node-RED-Versionen. Ein dafür erforderlicher Commit und Push braucht die gesonderte Freigabe gemäß [Release-Leitfaden](RELEASING.md).

**Freigabeumfang.** Die Freigabe umfasst Quellcode, Tests, Beispiele, Dokumentation und die oben beschriebenen Prüfungen im lokalen Arbeitsbaum. Git-Commit, Push, Tag und Veröffentlichung auf GitHub, npm oder in der Flow Library bleiben eigene Freigabeschritte.

Die Ergebnisse der Umsetzung, der geprüfte Paketinhalt und die offenen Release-Prüfungen stehen im [lokalen Abnahmebericht](ABNAHME-0.1.0.md).
