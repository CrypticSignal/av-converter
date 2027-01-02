// Report verified human visits and live presence to the logging service (see src/utils/logVisit.ts).
(function startHumanVisitTracking() {
  const BOT_UA = /bot\b|crawl|spider|slurp|headless|lighthouse|pagespeed|prerender|preview|scrape|fetch|curl\/|wget\/|python|java\/|go-http|axios|node-fetch|phantomjs|selenium|webdriver|puppeteer|playwright|cypress|facebookexternalhit|embedly|bingpreview|whatsapp|slackbot|discordbot|telegrambot|gptbot|claudebot|anthropic-ai|perplexity|bytespider|applebot/i;
  const isAutomated = () => {
    if (navigator.webdriver || !navigator.userAgent || BOT_UA.test(navigator.userAgent)) return true;
    if (navigator.userAgentData?.brands?.some((b) => /headless/i.test(b.brand))) return true;
    if (Array.isArray(navigator.languages) && navigator.languages.length === 0) return true;
    if (window._phantom || window.__nightmare || window.callPhantom || window.domAutomation || window.domAutomationController) return true;
    if (document.visibilityState === "visible" && window.outerWidth === 0 && window.outerHeight === 0) return true;
    return false;
  };
  if (isAutomated()) return;

  const presenceId = crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  const touch = (navigator.maxTouchPoints || 0) > 1;
  const events = ["pointerdown", "pointermove", "touchstart", "keydown", "scroll"];
  let verified = false;
  let active = false;
  let timer = null;

  const post = (url, body, keepalive = false) => {
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive,
    }).catch(() => {});
  };

  const startHeartbeat = () => {
    if (document.visibilityState !== "visible") return;
    active = true;
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (document.visibilityState === "visible") post("/logging/heartbeat", { presenceId, touch });
    }, 25000);
  };

  const sendLeave = () => {
    if (!active) return;
    active = false;
    if (timer) { clearInterval(timer); timer = null; }
    post("/logging/leave", { presenceId }, true);
  };

  const onHumanInteraction = async (event) => {
    if (verified || !event.isTrusted || document.visibilityState !== "visible") return;
    events.forEach((e) => window.removeEventListener(e, onHumanInteraction, true));
    if (isAutomated()) return;
    verified = true;

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") sendLeave();
      else if (document.visibilityState === "visible") {
        post("/logging/heartbeat", { presenceId, touch });
        startHeartbeat();
      }
    });
    window.addEventListener("pagehide", sendLeave);

    let alreadyLogged = false;
    try { alreadyLogged = sessionStorage.getItem("av_visit_logged") === "1"; } catch {}
    if (alreadyLogged) {
      post("/logging/heartbeat", { presenceId, touch });
      startHeartbeat();
      return;
    }
    try { sessionStorage.setItem("av_visit_logged", "1"); } catch {}
    startHeartbeat();

    let deviceModel = "Unknown Device";
    if (navigator.userAgentData) {
      try {
        const { model } = await navigator.userAgentData.getHighEntropyValues(["model"]);
        if (model) deviceModel = model;
      } catch {}
    }
    post("/logging/visit", { deviceModel, presenceId, touch }, true);
  };

  events.forEach((e) => window.addEventListener(e, onHumanInteraction, { capture: true, passive: true }));
})();

const canvas = document.getElementById("canvas");
canvas.width = window.innerWidth;
canvas.height = window.innerHeight;
const ctx = canvas.getContext("2d");
ctx.font = "20px arial";
ctx.fillText(`Window Dimensions: ${canvas.width}x${canvas.height}`, 0, 20);

if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)) {
  canvas.addEventListener("touchstart", isCircleHit);
  canvas.addEventListener(
    "touchmove",
    function (event) {
      event.preventDefault();
      event.stopPropagation();
    },
    false
  );
} else {
  canvas.addEventListener("mousemove", changeColour);
  canvas.addEventListener("mousedown", isCircleHit);
}

// If the user has visited the page Before, don't show the opening alert.
const isVisited = localStorage.getItem("isVisited");
if (isVisited !== "yes") {
  if (
    confirm(
      "This game tests your reaction speed. When you hit the circle, it spawns in a new location. How many times can you hit the circle in 10 seconds? If you miss the circle, you must start again."
    )
  ) {
    localStorage.setItem("isVisited", "yes");
  } else {
    window.location.href = "https://av-converter.com";
  }
}

// The centre of the first circle should be in the middle of the canvas.
let x = Math.round(canvas.width / 2);
let y = Math.round(canvas.height / 2);

// On a portrait display, make the diameter of the circle a fifth of the display height
// On a landscape display, make the diameter of the circle a tenth of the display width.
const radius = canvas.width < canvas.height ? canvas.height / 10 : canvas.width / 20;

// Function to create a circle.
function createCircle(x, y) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  ctx.stroke();
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
}

// Show the first circle.
createCircle(x, y);

let currentXLocation = x;
let currentYLocation = y;

// Make circle green when mouse is hovered on the circle.
function changeColour(event) {
  xPosition = event.offsetX;
  yPosition = event.offsetY;
  // Distance of hit from the centre of the circle.
  deltaX = xPosition - currentXLocation;
  deltaY = yPosition - currentYLocation;

  // Use a^2 + b^2 = c^2 to check if the hit is within the circle.
  if (deltaX * deltaX + deltaY * deltaY <= radius * radius) {
    ctx.beginPath();
    ctx.arc(currentXLocation, currentYLocation, radius, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fillStyle = "#32CD32";
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(currentXLocation, currentYLocation, radius, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fillStyle = "#FFFFFF";
    ctx.fill();
  }
}

function removeCircle(currentXLocation, currentYLocation) {
  ctx.beginPath();
  ctx.clearRect(
    currentXLocation - radius - 1,
    currentYLocation - radius - 1,
    radius * 2 + 2,
    radius * 2 + 2
  );
  ctx.closePath();
}

let timesHit = 0;

function newCircle() {
  timesHit += 1;
  x = Math.floor(Math.random() * (canvas.width - radius - radius)) + radius;
  y = Math.floor(Math.random() * (canvas.height - radius - radius)) + radius;
  removeCircle(currentXLocation, currentYLocation);
  createCircle(x, y);
  currentXLocation = x;
  currentYLocation = y;
}

let timer = 10;

async function showTimer() {
  timer -= 1;
  ctx.clearRect(canvas.width / 2, 0, 40, 20);
  ctx.fillText(timer, canvas.width / 2, 20);

  if (timer == 0) {
    if (localStorage.getItem("highScore") == null) {
      localStorage.setItem("highScore", timesHit);
    } else if (timesHit > localStorage.getItem("highScore")) {
      localStorage.setItem("highScore", timesHit);
    }

    const highScore = localStorage.getItem("highScore");

    if (
      confirm(
        `You hit the circle ${timesHit} times\nYour high score: ${highScore}\nTo play again, click on 'OK'`
      )
    ) {
      location.reload();
    } else {
      window.location.href = "https://av-converter.com";
    }
  } else if (timer < 0) {
    ctx.clearRect(0, 0, canvas.width, 20);
  }
}

let xPosition;
let yPosition;
let deltaX;
let deltaY;

function isCircleHit(event) {
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)) {
    touchIndex = event.touches.length - 1;
    xPosition = event.touches[touchIndex].clientX;
    yPosition = event.touches[touchIndex].clientY;
  } else {
    xPosition = event.clientX;
    yPosition = event.clientY;
  }

  // Distance of hit from the centre of the circle.
  const deltaX = xPosition - currentXLocation;
  const deltaY = yPosition - currentYLocation;

  // Use a^2 + b^2 = c^2 to check if the hit is within the circle.
  if (deltaX * deltaX + deltaY * deltaY <= radius * radius) {
    newCircle();

    if (timesHit == 1) {
      // Run the showTimer function every 1000 ms.
      setInterval(showTimer, 1000);
      ctx.clearRect(0, 0, canvas.width, 20);
    } else if (timesHit == 101) {
      location.reload();
    }
  } else {
    if (confirm("You missed the circle. You must start again!")) {
      location.reload();
    } else {
      window.location.href = "https://av-converter.com";
    }
  }
}