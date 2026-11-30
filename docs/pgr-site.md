# GCC PGR — new site (gccservices.in) protocol

Source: live page `https://gccservices.in/pgr/registercomplaints` read over CDP
(port 9222) plus its inline script (`inline.js`, 67,467 chars) and two live API
calls, 2026-11-28. Everything below is observed, not inferred, unless marked.

The old `erp.chennaicorporation.gov.in/pgr/citizen/BeforeReg.do` flow is gone and
its analysis has been deleted. No Struts, no JSESSIONID, no boundary tree, no
50-field multipart form.

---

## 1. What the page is

Single page, 4 steps in divs, jQuery 3.6/3.7 + Bootstrap 4 + SweetAlert2 +
Google Maps JS API. The map API key is embedded in the page
(`maps.googleapis.com/maps/api/js?key=AIzaSy...&callback=myMap&libraries=places`).
Leaflet is loaded but unused.

| Step | Div | Contents | Gate |
|---|---|---|---|
| 1 | `#step-1` | shareMobile Yes/No, shareEmail Yes/No, `#name`, `gender` radio (male/female/transgender), `#nextStep1` | name + gender + both radio answers; mobile 10 digits if shared; OTP if mobile shared |
| 2 | `#step-2` | `#googleMap`, `#pac-input` (place search), `#streetName` select, `#latitude_field`, `#longitude_field`, `#streetId` hidden, `#landmark`, `#nextStep2` | a street must be selected |
| 3 | `#step-3` | `#specificComplaintType`, `#specificComplaintSubType`, `#specificComplaintDetails`, `#specificComplaintImage`, plus an "others" variant (`#otherComplaintType`, `#otherComplaintSubType`, `#othercomplaintdetailsss`, `#uploadothers`), `#nextStep3` | type + sub type. **Details textarea is not validated** |
| 4 | `#step-4` | read only summary spans (`#summaryName`, `#summaryStreet`, `#summaryMobile`, `#summaryGender`, `#summaryEmail`, `#summaryComplaintTitle`, `#summaryComplaintType`, `#summaryDescription`, `#summaryLandmark`, `#summaryLatitude`, `#summaryLongitude`), `#submitButton` | none |

There is also an `#otpForm` modal with **5** single digit inputs (`#otp1..#otp5`).

---

## 2. The API surface

Four same-origin endpoints, all in the inline script. No CSRF token, no auth
header, no session dependency visible in the client code.

| Method | Path | Params | Returns |
|---|---|---|---|
| GET | `/pgr/api/getComplaintCategories` | none | `{"ComplaintCategoryListResult":[{"groupid","groupname","group":[{"id","complaintname","complaintlvl"}]}]}` |
| POST | `/pgr/api/register` | urlencoded, 11 fields below | `{"complaintNumber": "..."}` |
| GET | `/pgr/api/getdetails` | `mobileNo`, `complaintId`, `streetName` | `{"duplicate": true|false}` |
| GET | `/pgr/api/sendOTP` | `mobileNo`, `purpose=New User` | JSON array, `[{"Message":"SMS Send Successfully"}]` |
| GET | `/pgr/api/verifyOTP` | `otp` | plain text `Success` |

Live check: 17 groups, 327 subtypes, ids 10..30 for groups. Examples:
`17 Garbage` (15 subtypes), `20 Water Stagnation` (8), `10 Street Light` (8),
`18 Road and Footpath` (13), `19 Public Health` (32), `30 Flood` (6),
`28 MEGA STREETS - CONSTRUCTION PHASE` (120).

### The register payload (exact field names)

jQuery `$.ajax({type:'POST', data:{...}})` so the body is
`application/x-www-form-urlencoded`.

| Field | Source in the page | Notes |
|---|---|---|
| `ComplainantName` | `#name` via `#summaryName` | required |
| `ComplainantAddr` | `#summaryStreet` | **the street name**, not a postal address |
| `MobileNo` | `#mobileNo` | empty string when the citizen chose "No" |
| `Email` | `#email` | empty when not shared |
| `ComplaintTitle` | `#specificComplaintSubType option:selected` **text** | i.e. the sub type name, e.g. "Removal of Garbage". The comment in the code says groupname, the code sends the sub type |
| `ComplaintType` | `#specificComplaintSubType` **value** | the sub type id, e.g. `97` |
| `ComplaintDetails` | `#specificComplaintDetails` | free text, no client limit enforced |
| `StreetId` | `#streetId` | `road_id` from ArcGIS |
| `Comp_Image` | `$('#summaryImage').attr('src')` | see 5, effectively never sent |
| `latitude` | `#latitude_field` | 6 decimals, from map click |
| `longtitude` | `#longitude_field` | misspelled, keep it |
| `Landmark` | `#landmark` | set to the ArcGIS `type` of the road, e.g. `BRR`, `Interior` |
| `gender` | `#summaryGender` | lowercase `male`/`female`/`transgender` |

Response handling: `response["complaintNumber"]`, fallback `"N/A"`, then
`location.reload()`. There is also a dead `showSuccessAlert()` that hardcodes
"Complaint Number 123456".

---

## 3. Street resolution (the useful part)

No boundary dropdowns any more. A map click calls the GCC ArcGIS server directly
from the browser:

```
GET https://gisgcc.chennaicorporation.gov.in/server/rest/services/
    GCCDepts/EDPMobile2025/FeatureServer/0/query
    ?geometry={"y":<lat>,"x":<lng>}&geometryType=esriGeometryPoint
    &inSR=4326&defaultSR=4326&spatialRel=esriSpatialRelIntersects
    &distance=25&units=esriSRUnit_Meter
    &outFields=region,new_zone,new_ward,road_id,road_name,gis_id,type
    &returnGeometry=false&f=geojson
```

Live check at 13.0850, 80.2101 (Anna Nagar) returned 3 features:

```
{'region': 'Central', 'new_zone': '08', 'new_ward': '103', 'road_id': '76370',
 'road_name': 'Vth Avenue', 'gis_id': '103W_S152', 'type': 'BRR'}
{'region': 'Central', 'new_zone': '08', 'new_ward': '103', 'road_id': '76370',
 'road_name': 'Vth Avenue', 'gis_id': '103W_S152', 'type': 'Interior'}
{'region': 'Central', 'new_zone': '08', 'new_ward': '103', 'road_id': '76366',
 'road_name': 'Iind Avenue', 'gis_id': '103W_S079', 'type': 'BRR'}
```

So `road_id` is the `StreetId` the API wants, and this is a plain point lookup,
no auth, CORS-open in practice (the browser calls it cross-origin). The second
service the page uses for name search, `Hosted/Road_API/FeatureServer/0`, now
returns **"Service not found"**, so the site's own `#pac-input` autocomplete is
dead. The same `where=UPPER(road_name) LIKE '%...%'` query works on the
`EDPMobile2025` layer, which is what our server proxies instead.

The `#$('#streetName').change` handler sets `streetId = road_id` and
`landmark = type`. Nothing else from the feature is stored, so **zone and ward
are sent nowhere**, they only appear in the map tooltip.

---

## 4. Validation and duplicate rules

* Mobile: 10 digits, must not start with `0`, must not be ten identical digits.
* OTP (only when mobile is shared): `/pgr/api/sendOTP`, then 5 digits, then
  `/pgr/api/verifyOTP`, response must be the literal string `Success`.
  Closing the modal before verifying re enables the button; changing the number
  resets `otpVerified`.
* Duplicate check runs on step 3 → step 4 **only when mobile is shared**:
  `getdetails` with `mobileNo`, `complaintId` (sub type id) and lowercased
  `streetName`; if `duplicate` is true the page shows a warning and reloads,
  discarding the whole form.
* Photo: `accept` limited to jpeg/jpg/png, client check ≤ 1 MB, and that is all.

---

## 5. The photo is never actually uploaded

Step 3's `onchange` only validates type and size. `populateSummary()` hides
`#summaryImage` and appends the **file name** next to it. `Comp_Image` is read
from `$('#summaryImage').attr('src')`, and nothing in the 67 KB inline script
ever sets that src: there is no `FileReader`, no `toDataURL`, no `FormData`
anywhere in the file. So `Comp_Image` is `undefined` and jQuery drops the field.

Practical effect: the live site sends no image bytes at all, and the backend
cannot be receiving one. Anything we build should upload a real file, and the
dummy server accepts both shapes (see `server/dummy.py`).

---

## 6. What this means for our app

| Old assumption | New reality |
|---|---|
| Struts token, JSESSIONID, 50 fields | 11 urlencoded fields, stateless |
| Area → locality → street DB ids | one ArcGIS point query, 25 m |
| OTP mandatory to submit | OTP only if mobile is shared; we skip it |
| Photo mandatory for some types | photo is optional and currently dropped by the site |
| 400/200 char limits | no client limit on details |
| complaint number unknown | `complaintNumber` in the JSON response |

Open items to verify once, against the real backend, with a deliberate test
filing: whether `/pgr/api/register` accepts an empty `MobileNo` + no OTP
(the client allows it, the server is unverified), and whether `Comp_Image` as a
base64 string is accepted.
