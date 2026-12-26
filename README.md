# Handy-Sync

Gleicht Obsidian-Notizen am Handy mit einem GitHub-Repo ab, ohne Git und ohne weitere App.

- **Beim Öffnen** von Obsidian holt das Plugin automatisch alles Neue.
- **Hochladen** passiert nur auf Knopfdruck. Der Knopf zeigt, wie viele Änderungen offen sind, und vor dem Hochladen siehst du die Liste.

## Einrichten

1. **Zugriffstoken anlegen:** auf github.com unter *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*. Bei *Repository access* „Only select repositories“ und nur das Notizen-Repo wählen, bei *Permissions* „Contents: Read and write“.
2. **Plugin installieren:** in BRAT „Add beta plugin“ mit `lukgart/obsidian-handy-sync`, danach einschalten.
3. **Einstellungen von Handy-Sync:** Repo (`name/repo`) und Token eintragen und den Ordner wählen, der dem Repo entspricht.
4. **„Ersten Abgleich starten“** tippen. Vorher siehst du, was passieren wird. Schon vorhandene Dateien werden erkannt und nicht noch einmal geladen.

Obsidian Git muss auf diesem Gerät ausgeschaltet sein, und keine andere App darf denselben Ordner abgleichen.

Tipp: In den Obsidian-Einstellungen zur Oberfläche lässt sich „Handy-Sync: Änderungen hochladen“ auch als Befehl beim Herunterziehen festlegen.

## Was passiert, wenn …

| Fall | Ergebnis |
| --- | --- |
| dieselbe Notiz wurde hier und woanders geändert | Beide Fassungen bleiben. Die von GitHub liegt daneben, zum Beispiel als „Notiz (GitHub 2026-12-26 17.30).md“. |
| eine Notiz wurde woanders gelöscht | Sie kommt hier in den Papierkorb des Vaults (`.trash`). Bei mehr als 10 Löschungen wird vorher gefragt. |
| eine Notiz wurde hier gelöscht, aber woanders geändert | Sie kommt zurück. |
| GitHub ist beim Hochladen neuer | Erst wird geholt, dann hochgeladen. Überschrieben wird nichts. |
| die Verbindung bricht ab | Auf GitHub ändert sich entweder alles oder nichts. Einfach noch einmal tippen. |

Nicht abgeglichen werden `.obsidian`, `.trash`, `.git`, `.DS_Store` und Dateien über 40 MB. Das Token liegt im Schlüsselbund von Obsidian und wird nur an `api.github.com` geschickt.
