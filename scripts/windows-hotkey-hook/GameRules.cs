/// <summary>What is known about the focused window when deciding if it is a game.</summary>
internal sealed record FocusedApp(string ExePath, bool FullScreen, bool ExclusiveDirect3D, bool ListedByWindows);

internal static class GameRules
{
    // Windows lists these as games, but people type in them.
    private static readonly HashSet<string> NotGames = new(StringComparer.OrdinalIgnoreCase)
    {
        "RobloxStudioBeta.exe",
        "LeagueClient.exe",
        "LeagueClientUx.exe",
        "LeagueClientUxRender.exe",
        "RiotClientServices.exe",
        "Riot Client.exe",
        "steam.exe",
        "steamwebhelper.exe",
        "EpicGamesLauncher.exe",
        "UnrealEditor.exe",
        "Unity.exe"
    };

    // Installed in a new folder at each update, so Windows may not list it yet.
    private static readonly HashSet<string> AlwaysGames = new(StringComparer.OrdinalIgnoreCase)
    {
        "RobloxPlayerBeta.exe"
    };

    // Stores also install tools here, so a window from these must be full screen too.
    private static readonly string[] LibraryFolders =
    [
        @"\steamapps\common\",
        @"\Epic Games\",
        @"\XboxGames\",
        @"\EA Games\",
        @"\GOG Games\",
        @"\Riot Games\",
        @"\Ubisoft Game Launcher\games\"
    ];

    public static bool IsGame(FocusedApp app)
    {
        var name = app.ExePath[(app.ExePath.LastIndexOf('\\') + 1)..];
        if (NotGames.Contains(name))
        {
            return false;
        }

        return app.ListedByWindows
            || app.ExclusiveDirect3D
            || AlwaysGames.Contains(name)
            || (app.FullScreen && LibraryFolders.Any(folder => app.ExePath.Contains(folder, StringComparison.OrdinalIgnoreCase)));
    }
}
