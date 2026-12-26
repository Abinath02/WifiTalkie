# Where WifiTalkie Is Used, and by Whom

This is the research behind the field profiles (ADR-061). The app asks a new user where they work and what their job is, and then shows the guide that fits. The content lives in `src/core/fields/`.

## 1. What the app can and cannot do in the field

WifiTalkie needs Wi-Fi, not internet: one router, a few access points or a phone hotspot. That decides where it helps.

| Works well                                                        | Does not work                                                           |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A camp, a base, a ship, a site, a hall: people within Wi-Fi reach | Kilometres of open country without access points                        |
| Places without a mobile network or internet                       | Replacing a satellite phone, a VHF radio, an avalanche or ship's beacon |
| Tunnels and mines **with** access points inside                   | Through rock, or in explosive gas with a normal phone                   |

Every guide says this under Notes → "What Wi-Fi can do here".

## 2. Fields and actors

The role is the one a person usually needs in the team. The answer to the job question changes only the guide. **Rights still come from the admin's certificate.**

| Field                                                                     | Members                                          | Supervisors                                | Admin             |
| ------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------ | ----------------- |
| **Mine and tunnel**: Underground crews, quarries, tunnel building         | Miner, Machine operator                          | Blaster, Safety officer                    | Shift boss        |
| **Construction**: Building sites, roads, cranes, demolition               | Worker, Crane or machine operator                | Signaller, Safety officer                  | Site manager      |
| **Deep forest**: Rangers, research, trekking, timber work                 | Team member                                      | Tracker or guide, Last person, First aider | Team leader       |
| **Mountain**: Climbing, high treks, ski areas                             | Climber or trekker, Porter                       | Medic, Guide                               | Expedition leader |
| **Polar and snow**: Research camps, ice travel, cold stores               | Field scientist, Vehicle driver                  | Field safety guide, Doctor or medic        | Base leader       |
| **Desert**: Survey teams, oil and gas, convoys, tours                     | Team member, Driver                              | Lead vehicle, First aider                  | Convoy leader     |
| **Sea and boats**: Fishing, ships, harbours, diving support               | Crew, Lookout, Engineer                          | Mate                                       | Skipper           |
| **Disaster and rescue**: Earthquake, flood, landslide, fire, relief camps | Rescuer, Volunteer                               | Medic, Safety officer                      | Incident leader   |
| **Events and security**: Festivals, temples, stadiums, hotels, malls      | Steward, Guard                                   | First aid post, Area leader                | Control room      |
| **Factory and warehouse**: Production, stores, loading, repairs           | Operator or picker, Forklift driver, Maintenance | Line leader                                | Shift manager     |
| **Farm and plantation**: Fields, tea and rubber estates, livestock        | Field worker, Tractor driver, Sprayer            | Field supervisor                           | Owner or manager  |
| **Other team**: Friends, family, school, clubs, road trips                | Member                                           | Helper                                     | Leader            |

## 3. What the app does for a field

| Part                                                                                          | Where                                                      |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| First-time questions: place, job, noise, talk mode, working alone, charging, large button     | at the first start; again with Guide → Change              |
| Switches set from the answers: noise filter, hands-free, man-down, battery saver (Android)    | Settings shows and changes them                            |
| Site info: emergency number (tap to call), meeting point, hospital, notes, check-in time      | Guide → Today; admin and supervisors write it              |
| Headcount and roll call: "I'm OK", "Need help", who has not answered                          | Guide → Today and the talk screen                          |
| Check-in reminders: the person when it is due, leaders 10 minutes later, until "Off duty"     | the check-in time is part of the site info                 |
| In/out board: who is below, at sea or on a path, how many people, back by when, who is late   | Guide → Today; reminders also with the app closed          |
| "Everybody out": an alarm on every phone until its person answers, and who is not out yet     | Guide → Today; then over the whole app; Web console → Site |
| Danger board: what is dangerous, where, "Keep out" or "Take care", and who is there now       | Guide → Today; also when a trip there is planned           |
| Job board: what is needed, where, now or when possible, and who is on it                      | Guide → Today; your own on the talk screen too             |
| Supplies: what there is, where, how much is left, and "Ask for more"                          | Guide → Today; Web console → Site                          |
| Casualty card: what happened, reaction and breathing at each check, handover to the ambulance | Guide → First aid; while open on Today and the web console |
| Shift report for leaders: dangers, jobs, supplies, who is out, SOS, notes for the next shift  | Guide → Today, share or copy                               |
| All of this on a laptop at the base, with a bar for who needs help or is late                 | Web console → Site                                         |
| Tools: lightning, daylight, heat, cold and wind; the field's own first                        | Guide → Tools                                              |
| Checklist before the work, can be sent to the team                                            | Guide → Today                                              |
| First aid cards, the field's own first                                                        | Guide → First aid                                          |
| Survival tips and an SOS light (Morse, under two flashes a second)                            | Guide → Survive                                            |
| Dangers, Wi-Fi limits, who does what                                                          | Guide → Notes                                              |
| Quick messages; a tap fills the text field, it does not send                                  | Chat                                                       |

Everything is inside the app and works without any network. The texts are in English only.

## 4. Sources

First aid cards name their source and link to it.

**Pages that were read in full**

- St John Ambulance (UK): CPR, recovery position, severe bleeding, fractures, spinal injury, electrocution, carbon monoxide, chemical burns, poisoning, drowning, anaphylaxis, choking, heatstroke
- First Aid Training Cooperative (UK): [ATMIST handover](https://firstaidtrainingcooperative.co.uk/first-aid-acronyms-explained-atmist/), [reaction, ACVPU](https://firstaidtrainingcooperative.co.uk/acronyms-avpu/), [checks every 15 minutes or sooner](https://firstaidtrainingcooperative.co.uk/monitoring-vital-signs-in-a-casualty/). For the casualty card (ADR-070)
- National Fire Chiefs Council (UK): [handover of a casualty](https://nfcc.org.uk/?p=12250). An ATMIST form holds nothing that identifies the person; the name is told by mouth
- NHS (UK): burns, heat exhaustion and heatstroke, hypothermia, frostbite, altitude sickness, carbon monoxide
- WHO: treatment of snake bites
- US National Weather Service: lightning. US National Park Service: outdoor emergency plan

**Known only from the text that a web search showed**, because the site refused automated reading or the page was not opened: the Faculty of Pre-Hospital Care paper on crush injuries, the Wilderness Medical Society's frostbite guidance, US EPA, OSHA, NIOSH and CDC pages, RNLI, ready.gov, and the US Antarctic Program's field manual (check-in times, whiteout, stoves, crevasses). Cards that name one of these need a second look first.

**Formulas and limits in the tools (ADR-063)**

- Wind chill: [US National Weather Service](https://www.weather.gov/safety/cold-wind-chill-chart). A test checks its example, 0 °F at 15 mph feels like -19 °F.
- Heat index: [NWS Weather Prediction Center](https://www.wpc.ncep.noaa.gov/html/heatindex_equation.shtml), with both corrections. The four classes: [NWS Amarillo](https://www.weather.gov/ama/heatindex).
- Lightning, the 30 seconds and the 30 minutes: [NWS Shreveport](https://www.weather.gov/shv/swaw_spring_lightning).
- Frostbite times: [Environment Canada](https://www.canada.ca/en/services/environment/weather/severeweather/wind-chill-index.html), **known only from the text that a web search showed**. The band from -48 to -54 was not in that text; "less than 5 minutes" follows from the band above it.
- From general knowledge: the wind signs (Beaufort scale), the sunrise equation, and the usual trip times.

**Three points where sources disagree**

- **Crush injury**: older advice says never to free someone after 15 minutes. The Faculty of Pre-Hospital Care favours freeing them early. The card says so and tells the user to ask the emergency service.
- **Cold water**: the "1-10-1" rule is common but disputed, so the app does not use it.
- **Snake bites**: no tight tourniquet (WHO), although many people still learn it.

**General knowledge, not taken from a page that was read**: the checklists, the quick messages, the usual dangers of the danger board, the usual requests of the job board, the usual items of the supplies board, the usual accidents of the casualty card, the list of actors and what they do, most of the "main dangers" notes, the Wi-Fi reach figures, and the warning that normal phones are not explosion-proof.

## 5. Before real use

- A doctor or a trained first aider should read the first aid cards. **Nobody with medical training has checked them.** The same goes for the questions of the casualty card.
- The person responsible for safety on a site should check the field's checklist and notes against the local rules.
- The guide supports training. It does not replace it, and it says so above the first aid cards.
