# Release-Leitfaden

Fuer `@compeso/node-red-contrib-msg-queue` im Repository
`Harpau/node-red-contrib-msg-queue`. Dieser Leitfaden ist kein Auftrag zur
Veroeffentlichung.

Commit, Push auf `main`, Release-Tag, GitHub-Release, npm-Publish und der
Eintrag in der Node-RED Flow Library sind getrennte Schritte. Die
ausdrueckliche Benutzerfreigabe muss den ausgefuehrten Umfang abdecken.

## 1. Ausgangslage klaeren

```bash
git status --short --branch
git log -5 --oneline
git tag --list
npm view @compeso/node-red-contrib-msg-queue dist-tags versions --json --prefer-online
```

Vor der ersten Veroeffentlichung antwortet `npm view` mit `E404`. Lokale
Aenderungen erhalten. Eine bereits auf npm veroeffentlichte Version nicht
erneut verwenden.

## 2. Release vorbereiten

1. Version in `package.json` und `package-lock.json` gemeinsam setzen
   (`npm version <version> --no-git-tag-version`).
2. Im `CHANGELOG.md` den Abschnitt der Version mit dem Datum versehen
   (`## <version> (JJJJ-MM-TT)`).
3. Aendert sich das Dateiformat des Speichers, `FORMAT_VERSION` und den
   Lesepfad fuer vorhandene Daten pruefen; siehe AGENTS.md.

## 3. Validieren

```bash
npm ci
npm test
npm run test:e2e
npm audit
npm run pack:check
git diff --check
```

- `npm run test:e2e` packt das Paket, installiert das Tarball in ein
  temporaeres Node-RED-Benutzerverzeichnis und prueft es mit echten Neustarts
  und abgebrochenen Prozessen. Er verwendet das Node-RED aus `NODE_RED_DIR`,
  aus `node_modules/node-red` oder die globale Installation; die Version steht
  in der ersten Zeile der Ausgabe.
- Die deklarierten Mindestversionen lassen sich mit Docker pruefen, ohne lokal
  etwas zu installieren:

  ```bash
  docker run --rm -v "$PWD":/src:ro node:22.0.0-alpine sh -c 'mkdir /work && cd /src && tar cf - --exclude=./.dev --exclude=./node_modules --exclude=./.git . | (cd /work && tar xf -) && cd /work && npm test && npm install --no-save --no-audit --no-fund node-red@4.0.0 && npm run test:e2e'
  ```

- Die Editor-Oberflaeche in einem echten Node-RED ansehen: `npm run dev`
  startet eines auf <http://127.0.0.1:1890> mit den Beispiel-Flows. Beide
  Dialoge oeffnen und speichern, die Hilfe in Deutsch und Englisch ansehen.
- Mit `npm pack --json` das konkrete Artefakt erzeugen und Dateiliste,
  Version und Pruefsumme kontrollieren. Ausgeliefert werden `nodes`, `lib`,
  `examples`, README, CHANGELOG, LICENSE und `package.json`.
- Die Regeln der Flow Library vorab pruefen
  ([node-red-dev](https://github.com/node-red/node-red-dev-cli)):

  ```bash
  npx node-red-dev validate
  ```

- Ergebnis und Grenzen festhalten. Fruehere Testergebnisse nicht als erneuten
  Test ausgeben.

## 4. Mit vorhandener Freigabe veroeffentlichen

- Gepruefte Dateien committen und einen annotierten Tag `v<version>` auf den
  Release-Commit setzen. Nur den beauftragten Branch und Tag pushen.
- Vor dem ersten Push das GitHub-Repository `Harpau/node-red-contrib-msg-queue`
  anlegen (oeffentlich, ohne vorbefuellte Dateien). `repository`, `bugs` und
  `homepage` in `package.json` zeigen bereits dorthin.
- Zugang mit `gh auth status` und `npm whoami` pruefen. Keine Tokens oder
  Konfigurationsdateien mit Zugangsdaten ausgeben. Antwortet `npm whoami` mit
  `E401`, ist die gespeicherte Anmeldung abgelaufen; der Benutzer meldet sich
  dann selbst mit `npm login` neu an.
- Nach dem Push den CI-Lauf abwarten. Er prueft zusaetzlich Windows und macOS,
  die sich lokal nicht alle testen lassen.
- Bekommt ein Job keinen Runner, bricht GitHub ihn ab, ohne dass ein Test
  gelaufen ist, und der Lauf gilt als fehlgeschlagen. Bei 0.1.1 traf das den
  macOS-Job nach 15 Minuten in der Warteschlange ("The job was not acquired
  by Runner of type hosted even after multiple attempts"). Dann nur die
  abgebrochenen Jobs neu starten und das Ergebnis abwarten:

  ```bash
  gh run rerun <run-id> --failed
  ```

- Der Windows-Job meldet im Pack-Check eine andere Pruefsumme und eine
  groessere entpackte Groesse als die uebrigen Jobs. Sein Checkout hat
  Windows-Zeilenenden (CRLF); das Repository legt die Zeilenenden nicht ueber
  eine `.gitattributes` fest. Die Pruefsumme des lokalen Archivs deshalb mit
  den Linux- und macOS-Jobs vergleichen. Sie steht dort im Pack-Check
  (`npm notice shasum`) und in den End-to-End-Tests (`npm tarball`).
- Aus dem sauberen, geprueften Release-Checkout veroeffentlichen. Der Checkout
  muss ein gewoehnlicher Klon sein (`.git` ist ein Verzeichnis), sonst traegt
  npm keinen `gitHead` ein:

  ```bash
  npm publish --access public --tag latest --registry=https://registry.npmjs.org --browser=false
  ```

- npm kann trotz gueltiger Anmeldung eine gesonderte Zwei-Faktor-Bestaetigung
  verlangen. Den Publish dafuer in einem echten Terminal starten; ohne TTY
  bricht npm an dieser Abfrage ab. Der ausgegebene Link ist nur wenige Minuten
  gueltig. Passwoerter und Einmalcodes nicht im Chat oder in Dateien ablegen.
- Vor einem zweiten Versuch immer zuerst die Registry abfragen (siehe 1.): Ein
  Publish kann gelungen sein, obwohl der Link nicht mehr funktioniert, und die
  Registry nennt eine neue Version mitunter erst nach ein bis zwei Minuten.
- Wird ein neues Paket ueber npm Staged Publishing veroeffentlicht, legt npm
  zusaetzlich die oeffentliche Platzhalter-Version `0.0.0-stage` an
  ([Staged publishing](https://docs.npmjs.com/staged-publishing)). Sie enthaelt
  nur eine `package.json` und eine kurze README und stand bei 0.1.0 auch nach
  der Freigabe weiter in der Versionsliste. Massgeblich ist, dass `latest` auf
  die beauftragte Version zeigt.
- Erst nach bestaetigtem npm-Erfolg den GitHub-Release mit den Release Notes
  aus dem Changelog freischalten
  (`gh release create v<version> --title <version> --notes-file <datei> --verify-tag`).
  GitHub stellt Zeilenumbrueche in Release Notes als harte Umbrueche dar. Den
  Changelog-Abschnitt deshalb mit unveraendertem Wortlaut, aber ohne Umbrueche
  innerhalb der Absaetze uebergeben.

## 5. Veroeffentlichtes Paket und Katalog verifizieren

- Die Version auf npm frisch abfragen: `gitHead`, `dist.shasum`,
  `dist.integrity`. `latest` muss auf die beauftragte Version zeigen. Das
  veroeffentlichte Tarball mit dem getesteten Artefakt vergleichen.
- npm meldet nach dem Upload "Your package is being processed and may take a
  few minutes to become available". Die Registry fuehrt die Version dann
  frueher, als sie das Tarball ausliefert: Bei 0.1.1 erschien die Version nach
  gut einer Minute, die Tarball-URL (`dist.tarball`) antwortete aber noch rund
  fuenf Minuten lang mit 404, und `npm install` scheiterte so lange mit
  `E404`. Mit dem Vergleich des Tarballs und mit Pruefungen, die aus der
  Registry installieren, warten, bis die Tarball-URL antwortet.
- **Erste Veroeffentlichung:** Das Paket unter
  <https://flows.nodered.org/add/node> mit dem npm-Namen
  `@compeso/node-red-contrib-msg-queue` eintragen. Das erfordert eine Anmeldung
  mit dem GitHub-Konto und ist ein eigener Schritt nach dem npm-Publish; siehe
  [Node-RED Packaging](https://nodered.org/docs/creating-nodes/packaging#adding-to-flowsnoderedorg).
- **Spaetere Versionen:** Auf der
  [Paketseite](https://flows.nodered.org/node/@compeso/node-red-contrib-msg-queue)
  anmelden und **check for update** betaetigen.
- Die angezeigte Version kontrollieren und die
  [Scorecard](https://flows.nodered.org/node/@compeso/node-red-contrib-msg-queue/scorecard)
  oeffnen.
- Der Palette-Manager liest seine Versionen aus
  `https://catalogue.nodered.org/catalogue.json`. Diese Datei wird nur einige
  Male am Tag neu erzeugt; bis dahin erscheint das Paket dort nicht:

  ```bash
  curl -s https://catalogue.nodered.org/catalogue.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const m=j.modules.find(x=>x.id==="@compeso/node-red-contrib-msg-queue");console.log(j.updated_at,m&&m.version)})'
  ```

- Abschliessend den Git-Status pruefen und noch offene Schritte ausdruecklich
  nennen.
