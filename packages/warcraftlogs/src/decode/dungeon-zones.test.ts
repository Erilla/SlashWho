import { expect, it } from "vitest";

import { createRealmSpellings } from "./realms";
import { firstKillReports } from "./reports";

it("drops a dungeon boss filed under an outdoor zone and keeps an unknown one (#847)", () => {
  const fight = (id: number, name: string, zone: string, kill = true) => ({
    id,
    encounterID: 1_000 + id,
    name,
    startTime: 0,
    endTime: 60_000,
    kill,
    difficulty: 5,
    friendlyPlayers: [7],
    gameZone: { id: 2_000 + id, name: zone }
  });
  const result = firstKillReports(
    {
      data: {
        characterData: {
          character: {
            server: { normalizedName: "Silvermoon" },
            recentReports: {
              has_more_pages: false,
              data: [
                {
                  code: "dungeonNight",
                  startTime: 1_757_000_000_000,
                  zone: { id: 45, name: "Mythic+ Season 3" },
                  masterData: {
                    actors: [
                      {
                        id: 7,
                        name: "Sentinel",
                        server: "Silvermoon",
                        type: "Player"
                      }
                    ]
                  },
                  fights: [
                    fight(1, "So'leah", "K'aresh"),
                    fight(2, "So'azmi", "K'aresh", false),
                    fight(3, "L'ura", "The Seat of the Triumvirate"),
                    fight(4, "A Boss Nobody Has Catalogued", "K'aresh"),
                    fight(5, "Another Unknown Boss", "K'aresh", false)
                  ]
                }
              ]
            }
          }
        }
      }
    },
    { region: "eu", realm: "silvermoon", name: "sentinel" },
    createRealmSpellings()
  );

  expect(result).toMatchObject({
    kind: "evidence",
    kills: [{ bossName: "A Boss Nobody Has Catalogued" }],
    wipes: [{ bossName: "Another Unknown Boss" }]
  });
});
