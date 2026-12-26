# Handy-Sync

Gleicht Obsidian-Notizen am Handy mit einem GitHub-Repo ab, ohne Git und ohne weitere App.

- **Beim Öffnen** von Obsidian holt das Plugin automatisch alles Neue.
- **Hochladen** passiert nur auf Knopfdruck. Der Knopf zeigt, wie viele Änderungen offen sind, und vor dem Hochladen siehst du die Liste.

## Einrichten

1. **Zugriffstoken anlegen:** auf github.com unter *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*. Bei *Repository access* „Only select repositories“ und nur das Notizen-Repo wählen, bei *Permissions* „Contents: Read and write“. Mehr braucht das Plugin nicht. Wähle ein Ablaufdatum; ein verlorenes Handy sperrst du aus, indem du das Token dort löschst.
2. **Plugin installieren:** in BRAT „Add beta plugin“ mit `lukgart/obsidian-handy-sync`, danach einschalten.
3. **Einstellungen von Handy-Sync:** Repo (`name/repo`) und Token eintragen. Den passenden Ordner erkennt das Plugin selbst an den Dateien.
4. **„Ersten Abgleich starten“** tippen. Vorher siehst du, was passieren wird. Schon vorhandene Dateien werden erkannt und nicht noch einmal geladen. Ist eine Datei hier anders, gilt die Fassung von GitHub; die von hier bleibt als Kopie daneben oder kommt auf Wunsch in den Papierkorb. Nur Dateien der Sortierung (`.sortierung`) werden ohne Kopie ersetzt.

Das Repo muss privat sein. Obsidian Git muss auf diesem Gerät ausgeschaltet sein, und keine andere App darf denselben Ordner abgleichen.

Tipp: In den Obsidian-Einstellungen zur Oberfläche lässt sich „Handy-Sync: Änderungen hochladen“ auch als Befehl beim Herunterziehen festlegen.

## Was passiert, wenn …

| Fall | Ergebnis |
| --- | --- |
| dieselbe Notiz wurde hier und woanders geändert | Beide Fassungen bleiben. Die von GitHub liegt daneben, zum Beispiel als „Notiz (GitHub 2026-12-26 17.30).md“. |
| eine Notiz wurde woanders gelöscht | Sie kommt hier in den Papierkorb des Vaults (`.trash`). Bei mehr als 10 gelöschten oder geleerten Dateien wird vorher gefragt; Verschobenes zählt nicht mit. Das iPhone zeigt diesen Ordner nicht an, die alte Fassung findest du aber auch im Verlauf auf GitHub. |
| eine Notiz wurde hier gelöscht, aber woanders geändert | Sie kommt zurück. |
| GitHub ist beim Hochladen neuer | Erst wird geholt, dann hochgeladen. Überschrieben wird nichts. |
| auf GitHub wurde ein älterer Stand wiederhergestellt | Beim Hochladen und bei „Jetzt holen“ wirst du gefragt, ob er gelten soll. |
| die Verbindung bricht ab | Auf GitHub ändert sich entweder alles oder nichts. Einfach noch einmal tippen. |

## Was abgeglichen wird und was nicht

- Abgeglichen wird alles im gewählten Ordner, auch versteckte Dateien wie `.claude/…` oder `.env`. Eine `.gitignore` wird nicht beachtet. Vor dem Hochladen steht jede Datei in der Liste.
- Nie abgeglichen wird, was mit `.obsidian` beginnt, außerdem `.trash`, `.git`, `.DS_Store`, Verknüpfungen und Dateien über 20 MB.

## Sicherheit

- Das Token liegt im Schlüsselbund von Obsidian, nicht in den Plugin-Daten, und wird nur an `api.github.com` geschickt. Andere Plugins im selben Vault könnten es dort lesen, installiere also nur Plugins, denen du vertraust.
- Es gibt keine Statistik und keine Verbindung zu anderen Diensten.
