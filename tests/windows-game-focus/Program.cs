// Runs GameRules.cs against made-up windows. Prints one "ok NAME" or
// "not ok NAME" line per case; see tests/game-focus.test.mjs.
var failures = 0;

void Case(string name, bool expected, string exe, bool fullScreen = false, bool exclusive = false, bool listed = false)
{
    var ok = GameRules.IsGame(new FocusedApp(exe, fullScreen, exclusive, listed)) == expected;
    failures += ok ? 0 : 1;
    Console.WriteLine($"{(ok ? "ok" : "not ok")} {name}");
}

Case("listed by Windows, windowed", true, @"C:\Games\bf6.exe", listed: true);
Case("exclusive full screen", true, @"D:\Old\game.exe", fullScreen: true, exclusive: true);
Case("store game, full screen", true, @"G:\SteamLibrary\steamapps\common\Foo\Foo.exe", fullScreen: true);
Case("store tool in a window", false, @"G:\SteamLibrary\steamapps\common\Blender\blender.exe");
Case("Roblox before Windows lists it", true, @"C:\Roblox\Versions\version-1\RobloxPlayerBeta.exe");
Case("Roblox Studio, listed by Windows", false, @"C:\Roblox\Versions\version-1\RobloxStudioBeta.exe", listed: true);
Case("League client, listed by Windows", false, @"C:\Riot Games\League of Legends\LeagueClientUx.exe", listed: true);
Case("Unreal Editor, full screen", false, @"C:\Program Files\Epic Games\UE_5.6\Engine\Binaries\Win64\UnrealEditor.exe", fullScreen: true);
Case("browser video, full screen", false, @"C:\Program Files\Google\Chrome\Application\chrome.exe", fullScreen: true);

return failures == 0 ? 0 : 1;
