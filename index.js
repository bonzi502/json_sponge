const express = require("express");
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const PUBLIC_SCENES_FILE = path.join(__dirname, "data", "public-scenes.json");

app.use(express.json({ limit: "2mb" }));
app.use(express.static(PUBLIC_DIR));

let publicScenesCache = null;
let publicScenesWriteQueue = Promise.resolve();

async function getPublicScenes() {
    if (publicScenesCache) return publicScenesCache;

    try {
        const contents = await fs.promises.readFile(PUBLIC_SCENES_FILE, "utf8");
        const parsed = JSON.parse(contents);
        if (!Array.isArray(parsed)) {
            throw new Error("Public scene storage must contain a JSON array.");
        }
        publicScenesCache = parsed;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        publicScenesCache = [];
    }

    return publicScenesCache;
}

function savePublicScenes() {
    publicScenesWriteQueue = publicScenesWriteQueue.catch(() => {}).then(async () => {
        const scenes = await getPublicScenes();
        await fs.promises.mkdir(path.dirname(PUBLIC_SCENES_FILE), { recursive: true });
        const temporaryFile = `${PUBLIC_SCENES_FILE}.${process.pid}.tmp`;
        await fs.promises.writeFile(
            temporaryFile,
            JSON.stringify(scenes, null, 2),
            "utf8"
        );
        await fs.promises.rename(temporaryFile, PUBLIC_SCENES_FILE);
    });

    return publicScenesWriteQueue;
}

function sceneText(value, maxLength, label, required = false) {
    if (value === undefined || value === null) {
        if (required) throw new Error(`${label} is required.`);
        return "";
    }

    if (typeof value !== "string") {
        throw new Error(`${label} must be text.`);
    }

    const cleaned = value.trim();
    if (required && !cleaned) throw new Error(`${label} is required.`);
    if (cleaned.length > maxLength) {
        throw new Error(`${label} must be ${maxLength} characters or fewer.`);
    }
    return cleaned;
}

function sceneNumber(value, fallback, min, max, label) {
    if (value === undefined || value === null) return fallback;
    const number = Number(value);
    if (!Number.isFinite(number) || number < min || number > max) {
        throw new Error(`${label} must be between ${min} and ${max}.`);
    }
    return number;
}

function sceneAsset(value, folders, label) {
    if (typeof value !== "string") {
        throw new Error(`${label} must be an app asset path.`);
    }

    const folderPattern = folders.join("|");
    const pattern = new RegExp(`^/(?:${folderPattern})/[A-Za-z0-9._-]+\\.glb$`, "i");
    const resolved = path.resolve(PUBLIC_DIR, `.${value}`);
    if (
        !pattern.test(value) ||
        !resolved.startsWith(`${PUBLIC_DIR}${path.sep}`) ||
        !fs.existsSync(resolved)
    ) {
        throw new Error(`${label} must point to an existing local GLB asset.`);
    }

    return value;
}

function normalizePublicSceneCommands(commands) {
    if (!Array.isArray(commands) || commands.length === 0 || commands.length > 100) {
        throw new Error("A public scene must contain between 1 and 100 commands.");
    }

    const allowedKeys = [
        "title",
        "map",
        "evidence",
        "createCharacter",
        "createNPCS",
        "createTraffic",
        "target",
        "text",
        "wait",
        "song",
        "remove"
    ];

    const normalized = commands.map((command, index) => {
        if (!command || typeof command !== "object" || Array.isArray(command)) {
            throw new Error(`Command ${index + 1} must be an object.`);
        }

        const keys = Object.keys(command);
        if (keys.some((key) => !allowedKeys.includes(key))) {
            throw new Error(`Command ${index + 1} contains an unsupported field.`);
        }

        if (typeof command.title === "string") {
            return { title: sceneText(command.title, 120, "Scene title", true) };
        }

        if (command.map !== undefined) {
            return { map: sceneAsset(command.map, ["maps"], "Map") };
        }

        if (command.evidence !== undefined) {
            const evidence = sceneText(command.evidence, 2000, "Evidence URL", true);
            let url;
            try {
                url = new URL(evidence, "https://public-scenes.invalid");
            } catch {
                throw new Error(`Command ${index + 1} has an invalid evidence URL.`);
            }
            if (
                !["http:", "https:"].includes(url.protocol) ||
                url.username ||
                url.password
            ) {
                throw new Error(`Command ${index + 1} has an invalid evidence URL.`);
            }
            return { evidence };
        }

        if (command.createCharacter !== undefined) {
            const character = command.createCharacter;
            if (!character || typeof character !== "object" || Array.isArray(character)) {
                throw new Error(`Command ${index + 1} has invalid character data.`);
            }
            const position = character.position === undefined
                ? [0, 0, 0]
                : character.position;
            if (
                !Array.isArray(position) ||
                position.length !== 3 ||
                position.some((part) => !Number.isFinite(Number(part)) || Math.abs(Number(part)) > 100)
            ) {
                throw new Error(`Command ${index + 1} has an invalid character position.`);
            }

            const model = character.model || character.glb;
            return {
                createCharacter: {
                    name: sceneText(character.name || "Character", 80, "Character name", true),
                    model: sceneAsset(model, ["characters", "npcs"], "Character model"),
                    position: position.map(Number),
                    scale: sceneNumber(character.scale, 1, 0.1, 10, "Character scale"),
                    prompt: sceneText(character.prompt || "", 2000, "Character prompt"),
                    fishaudio: sceneText(character.fishaudio || "", 100, "Voice ID")
                }
            };
        }

        if (command.createNPCS !== undefined) {
            const npcs = command.createNPCS;
            if (!npcs || typeof npcs !== "object" || Array.isArray(npcs)) {
                throw new Error(`Command ${index + 1} has invalid NPC data.`);
            }
            const models = npcs.models || npcs.glbs;
            if (!Array.isArray(models) || models.length < 1 || models.length > 10) {
                throw new Error(`Command ${index + 1} needs between 1 and 10 NPC models.`);
            }

            return {
                createNPCS: {
                    count: Math.floor(sceneNumber(npcs.count, 1, 1, 30, "NPC count")),
                    models: models.map((model) => sceneAsset(model, ["npcs"], "NPC model")),
                    rangePos: sceneNumber(npcs.rangePos, 15, 0, 50, "NPC range"),
                    wander: Boolean(npcs.wander)
                }
            };
        }

        if (command.createTraffic !== undefined) {
            const traffic = command.createTraffic;
            if (!traffic || typeof traffic !== "object" || Array.isArray(traffic)) {
                throw new Error(`Command ${index + 1} has invalid traffic data.`);
            }
            if (!Array.isArray(traffic.cars) || traffic.cars.length < 1 || traffic.cars.length > 5) {
                throw new Error(`Command ${index + 1} needs between 1 and 5 car models.`);
            }

            return {
                createTraffic: {
                    cars: traffic.cars.map((car) => sceneAsset(car, ["cars"], "Car model")),
                    speed: sceneNumber(traffic.speed, 5, 0, 100, "Traffic speed"),
                    count: Math.floor(sceneNumber(traffic.count, 1, 1, 20, "Car count"))
                }
            };
        }

        if (typeof command.target === "string" && typeof command.text === "string") {
            return {
                target: sceneText(command.target, 80, "Dialogue target", true),
                text: sceneText(command.text, 2000, "Dialogue text", true)
            };
        }

        if (command.wait !== undefined) {
            return { wait: Math.floor(sceneNumber(command.wait, 0, 0, 60000, "Wait")) };
        }

        if (command.song !== undefined) {
            const song = sceneText(command.song, 1000, "Song", true);
            if (
                !/^https:\/\//i.test(song) &&
                !/^\.?\/music\/[A-Za-z0-9._-]+\.mp3$/i.test(song)
            ) {
                throw new Error("Public scene songs must use HTTPS or a local music file.");
            }
            return { song };
        }

        if (typeof command.remove === "string") {
            return { remove: sceneText(command.remove, 80, "Character name", true) };
        }

        throw new Error(`Command ${index + 1} is not supported in public scenes.`);
    });

    const serialized = JSON.stringify(normalized);
    if (Buffer.byteLength(serialized, "utf8") > 512 * 1024) {
        throw new Error("A public scene must be smaller than 512 KB.");
    }

    return normalized;
}

function publicSceneSummary(scene) {
    return {
        id: scene.id,
        title: scene.title,
        description: scene.description,
        createdAt: scene.createdAt
    };
}

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const FISH_API_KEY = process.env.FISH_API_KEY;
const FISH_MODEL = process.env.FISH_MODEL || "s2.1-pro-free";

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function sendError(res, status, message) {
    return res.status(status).json({
        success: false,
        error: message
    });
}

async function readGroq(prompt, systemPrompt) {
    if (!GROQ_API_KEY) {
        throw new Error("GROQ_API_KEY is not configured.");
    }

    const response = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${GROQ_API_KEY}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                model: GROQ_MODEL,
                messages: [
                    {
                        role: "system",
                        content: systemPrompt
                    },
                    {
                        role: "user",
                        content: prompt
                    }
                ],
                temperature: 0.7,
                max_tokens: 6000
            })
        }
    );

    const data = await response.json();

    if (!response.ok) {
        throw new Error(
            data.error?.message || "Groq API request failed."
        );
    }

    return data.choices?.[0]?.message?.content || "";
}

function extractJSON(text) {
    let cleaned = text.trim();

    cleaned = cleaned
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/, "");

    const first = cleaned.indexOf("[");
    const last = cleaned.lastIndexOf("]");

    if (first === -1 || last === -1) {
        throw new Error("AI did not return a valid episode array.");
    }

    return JSON.parse(cleaned.slice(first, last + 1));
}

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/status", (req, res) => {
    res.json({
        success: true,
        server: "Episode Generator",
        groq: Boolean(GROQ_API_KEY),
        fishAudio: Boolean(FISH_API_KEY)
    });
});

// --------------------------------------------------
// PUBLIC SCENES
// --------------------------------------------------

app.get("/api/scenes", async (req, res) => {
    try {
        const scenes = await getPublicScenes();
        res.json({
            success: true,
            scenes: scenes.map(publicSceneSummary)
        });
    } catch (error) {
        console.error("Public scene list error:", error);
        sendError(res, 500, "Could not load public scenes.");
    }
});

app.get("/api/scenes/random", async (req, res) => {
    try {
        const scenes = await getPublicScenes();
        if (!scenes.length) {
            return sendError(res, 404, "No public scenes have been published yet.");
        }

        const excludedId = String(req.query.exclude || "");
        const candidates =
            scenes.filter((scene) => scene.id !== excludedId).length > 0
                ? scenes.filter((scene) => scene.id !== excludedId)
                : scenes;
        const scene = candidates[Math.floor(Math.random() * candidates.length)];
        res.json({ success: true, scene });
    } catch (error) {
        console.error("Random public scene error:", error);
        sendError(res, 500, "Could not select a random public scene.");
    }
});

app.get("/api/scenes/:id", async (req, res) => {
    try {
        const scenes = await getPublicScenes();
        const scene = scenes.find((item) => item.id === req.params.id);
        if (!scene) return sendError(res, 404, "Public scene not found.");
        res.json({ success: true, scene });
    } catch (error) {
        console.error("Public scene error:", error);
        sendError(res, 500, "Could not load the public scene.");
    }
});

app.post("/api/scenes", async (req, res) => {
    let commands;
    let title;
    let description;
    try {
        commands = normalizePublicSceneCommands(req.body?.commands);
        const jsonTitle = commands.find((command) => command.title)?.title;
        title = sceneText(req.body?.title || jsonTitle, 100, "Scene title", true);
        description =
            sceneText(req.body?.description || "", 2000, "Scene description") ||
            "[ONLY MADE WITH JSON]";
    } catch (error) {
        return sendError(res, 400, error.message);
    }

    try {
        const scenes = await getPublicScenes();
        if (scenes.length >= 500) {
            return sendError(res, 409, "The public scene library is full.");
        }

        const scene = {
            id: randomUUID(),
            title,
            description,
            commands,
            createdAt: new Date().toISOString()
        };
        scenes.unshift(scene);
        await savePublicScenes();
        res.status(201).json({
            success: true,
            scene: publicSceneSummary(scene)
        });
    } catch (error) {
        console.error("Publish public scene error:", error);
        sendError(res, 500, "Could not publish this scene.");
    }
});

// --------------------------------------------------
// AI EPISODE GENERATOR
// --------------------------------------------------

app.post("/api/ai", async (req, res) => {
    try {
        const prompt = String(req.body.prompt || "").trim();

        if (!prompt) {
            return sendError(res, 400, "Missing episode prompt.");
        }

        if (prompt.length > 5000) {
            return sendError(res, 400, "Prompt is too long.");
        }

        const systemPrompt = `
You are an episode generator for json-sponge.

Generate ONLY a valid JSON array. Do not use Markdown.

Project setting:
- Available Maps: 
/maps/krusty-krabs.glb
/maps/bikini1.glb
/maps/conch.glb
/maps/bus.glb
/maps/boating-school.glb
- Perch is a news fish reporter.
- Plankton is a plankton.
- Squidward is a squid.
- Spongebob is the main character in the show.
- Mr. krabs is a krab that owns the kursty krab.
- Mrs. puff owns the biating school.
- Patrick is a starfish.
- The built-in character models:
/characters/
perch.glb
plankton.glb
patrick.glb
spongebob.glb
squidward.glb
and more
for mr krabs:
mr-krabs.glb
for Mrspuff:
puff.glb
do not always use those.
- Fish Audio voice IDs, when needed, are configured for anyone.
perch: 89ad149cdb9b432ead021c5bc60236c9
plankton: 7c71952bfb624de1a54e6b47a04c4bff
squidward: faa6ab0c00e4476b84a9226326acedea
spongebob: 9845e056f37b470d9a1005e41c864e25
mr. krabs: 394d3112f0da41049c42177f3ca31c5a
patrick: d1520b60870b4e9aa01eab5bfefb1c45
mrs. puff: d5eba1f3cc0046278d47b644662a2cea
Supported commands:

1. Create a character:
{
  "createCharacter": {
    "name": "Perch",
    "model": "/characters/perch.glb",
    "position": [0, 0, 0],
    "prompt": "A friendly fish reporter."
    "fishaudio": your fish audio id idk lol
  }
}
Do not make the caracters aligned in a line. They should be at random positions MAX RANGE: 25.
2. Create multiple NPCs:
{
  "createNPCS": {
    "count": 2,
    "models": ["/npcs/fish1.glb", "/npcs/fish2.glb", "/npcs/fish3.glb", "/npcs/fish4.glb", "/npcs/fish5.glb"],
    "rangePos": 15,
    "wander": true
  }
}
Directory: /npcs/fish[1-5].glb
3. Create traffic:
{
  "createTraffic": {
    "cars": ["/cars/car1.glb", "/cars/car2.glb"], !THESE ARE IMPORTANT!
    "speed": 5,
    "count": 1
  }
}

4. Dialogue:
{
  "target": "Perch",
  "text": "Hello!"
}

5. Load a map:
{
  "map": "/maps/[MAP OF THE LIST]"
}
(Important, do not forget)
6. Title card:
{"title" THE EPISODE TITLE IDK MAYBE NOT MORE THAT 10 WORDS}
(Important, do not forget)
Do nut put the title card after the map loads, should be before.
7. Song Topic (Nobody talks because it's a song topic):
{"song": the url ok}
e.g. plankton sings https://file.garden/admjlfLFIEinF_Vh/Your%20Favorite%20Martian%20-%20Friend%20Zone%20%5BOfficial%20Music%20Video%5D.mp3 (do not always use the example)
Do not put the song at the start, put the song when all the characters, and npcs were created.
Do not always use the {song} command.
Do not always use it except when their prompt includes "sings".
never invent song urls.
8. Endless Traffic Jam
{
    "endlessTraffic": {
      "cars": ["/cars/car1.glb", "/cars/car2.glb"],
      "speed": 10,
      "count": 10
    },
"delay": 1000
  },
  Do not always use that.
9. Scene evidence (only when a real URL is supplied):
{"evidence": "https://example.com/image.jpg"}
The URL can point to an image or video. Never invent evidence URLs.
Rules:
- Create characters before their dialogue.
- Dialogue targets must match character names; generated NPCs are named "NPC 1", "NPC 2", and so on.
- Use only these supported command formats and fields.
- Use the built-in model or a valid model URL supplied by the user. Never invent asset URLs.
- Only include a Fish Audio voice ID if one is explicitly configured for that character; otherwise omit it.
- Keep the episode suitable for a general audience.
- Output valid JSON only.
- Do not use "dialogue": {}. Use {"target": "Perch", text: "hello!"}
- The characters must have a valid conversation (like talking more than 1 time in a episode.)
`;

        const output = await readGroq(prompt, systemPrompt);
        const episode = extractJSON(output);

        if (!Array.isArray(episode)) {
            throw new Error("Generated episode is not an array.");
        }

        res.json({
            success: true,
            episode
        });

    } catch (error) {
        console.error("AI episode error:", error);
        sendError(res, 500, error.message);
    }
});

// --------------------------------------------------
// CHARACTER AI DIALOGUE
// --------------------------------------------------

app.post("/api/character-ai", async (req, res) => {
    try {
        const {
            prompt,
            message,
            name
        } = req.body;

        if (!message || typeof message !== "string") {
            return sendError(res, 400, "Missing character message.");
        }

        const personality = String(
            prompt || "You are a friendly fictional character."
        ).slice(0, 2000);

        const characterName = String(name || "Character").slice(0, 60);

        const response = await readGroq(
            message.slice(0, 3000),
            `
You are ${characterName} in a fictional 3D episode.

Personality:
${personality}

Stay in character.
Respond naturally and concisely.
Do not claim to be a real person.
`
        );

        res.json({
            success: true,
            text: response
        });

    } catch (error) {
        console.error("Character AI error:", error);
        sendError(res, 500, error.message);
    }
});

// --------------------------------------------------
// FISH AUDIO TEXT TO SPEECH
// --------------------------------------------------

app.post("/api/fish", async (req, res) => {
    try {
        if (!FISH_API_KEY) {
            return sendError(res, 500, "FISH_API_KEY is not configured.");
        }

        const text = String(req.body.text || "").trim();
        const voiceId = String(req.body.fishaudio || "").trim();

        if (!text) {
            return sendError(res, 400, "Missing speech text.");
        }

        if (text.length > 3000) {
            return sendError(res, 400, "Speech text is too long.");
        }

        if (!voiceId) {
            return sendError(res, 400, "Missing Fish Audio voice ID.");
        }

        const response = await fetch("https://api.fish.audio/v1/tts", {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${FISH_API_KEY}`,
                "Content-Type": "application/json",
                "model": FISH_MODEL
            },
            body: JSON.stringify({
                text,
                reference_id: voiceId,
                format: "mp3"
            })
        });

        if (!response.ok) {
            const errorText = await response.text();

            console.error("Fish Audio error:", errorText);

            return sendError(
                res,
                response.status,
                "Fish Audio could not generate speech."
            );
        }

        const audio = Buffer.from(await response.arrayBuffer());

        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Content-Length", audio.length);
        res.setHeader("Cache-Control", "no-store");

        res.send(audio);

    } catch (error) {
        console.error("Fish Audio error:", error);
        sendError(res, 500, error.message);
    }
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
    console.log("--------------------------------");
    console.log("3D Episode Generator");
    console.log(`Running on port ${PORT}`);
    console.log("--------------------------------");
});
