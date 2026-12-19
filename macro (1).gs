var TIME_ZONE = "Asia/Jakarta";

/** @OnlyCurrentDoc */
function addRowRecStart(type_timer, x, notes=null) {
  let sh_agr = SpreadsheetApp.getActive().getSheetByName("aggregate");
  let sh = SpreadsheetApp.getActive().getSheetByName(type_timer);
  if (!sh.getRange(sh.getLastRow(), 2).isBlank()) {
  // let sheet = SpreadsheetApp.getActive().getSheetByName("work-records");
    var day_0 = new Date();
    day = new Date(day_0.toLocaleString("en-US", {timeZone: TIME_ZONE}))
    var data = [day_0, null, x];
    if (notes != null)
        data.push(null);
        data.push(notes);
    sh.appendRow(data);
    // sh.getRange(sh.getLastRow(), 2).setValue(new Date());

    // Aggregate sheet part
    let last = sh.getLastRow();
    sh_agr.appendRow([
      type_timer,
      "='"+type_timer+"'!A"+last,
      "='"+type_timer+"'!B"+last,
      "='"+type_timer+"'!C"+last,
      "='"+type_timer+"'!D"+last,
      "='"+type_timer+"'!E"+last
    ]);

    // work-record break start
    if ((day.getDay()>0 && day.getDay()<6) &&
      (((day.getHours()>=9) ) && (day.getHours()<18))  &&
      (type_timer != "work-records")) {
      addRowRecStart("work-records", -1, "Auto break by "+type_timer);
    }
  }
  else {
    throw type_timer+" timer is already started"
  }
}

function addRowWorkStartBreak() {
  return addRowRecStart("work-records", 1)
}
function addRowWorkStartWork() {
  return addRowRecStart("work-records", -1)
}

function addRowRecEnd(type_timer, x, notes=null) {
  let sh = SpreadsheetApp.getActive().getSheetByName(type_timer);
  if (sh.getRange(sh.getLastRow(), 2).isBlank()) {
    var x_sheet = sh.getRange(sh.getLastRow(), 3).getValues();
    if (x != x_sheet)
      throw "Stop button and start type mismatch. x="+x+" rang="+x_sheet;
    else {
      sh.getRange(sh.getLastRow(), 2).setValue(new Date());
      sh.getRange(sh.getLastRow(), 4).setFormulaR1C1("=R[0]C3*(R[0]C2-R[0]C1)");
      if (notes) {
        var val = sh.getRange(sh.getLastRow(), 5).getValues();
        sh.getRange(sh.getLastRow(), 5).setValue(val+";\n "+notes);
      }
    }

    // work-record part resume (stop breaking)
    if (type_timer != "work-records") {
      let sh_wo = SpreadsheetApp.getActive().getSheetByName("work-records");
      if ((sh_wo.getRange(sh_wo.getLastRow(), 2).isBlank()) &&
        (sh_wo.getRange(sh_wo.getLastRow(), 3).getValues() == -1)) {
        addRowRecEnd("work-records", -1, "AutoStop break by "+type_timer)
      }
    }
  }
  else {
    throw type_timer+" timer haven't been started yet"
  }
  // sheet.appendRow([new Date()]);
}

function addRowWorkEndWork() {
  return addRowRecEnd("work-records", -1)
}
function addRowWorkEndBreak() {
  return addRowRecEnd("work-records", 1)
}

function doGet(e) {
  var state = e.parameter.state;
  var additional_state = 1;
  if ("additional_state" in e.parameter)
    var additional_state = e.parameter.additional_state;
  var timerType = e.parameter.timer_type;

  var datetime = new Date();
  datetime = new Date(datetime.toLocaleString("en-US", {timeZone: TIME_ZONE}))
  
  if (state == "start")
      addRowRecStart(timerType, additional_state);
    else if (state == "stop")
      addRowRecEnd(timerType, additional_state);
    else
      throw "Mismatch work-break timertype and state";
  // if (timerType == "work-break") {
  //   if (state == "start")
  //     addRowWorkStartBreak()
  //   else if (state == "stop")
  //     addRowWorkEndBreak()
  //   else
  //     throw "Mismatch work-break timertype and state"
  // }
  // var day = new Date();
  // // const timeZone = AdsApp.currentAccount().getTimeZone();
  // // const timeZone = Session.getScriptTimeZone();
  // // console.log("timezone="+timeZone);
  // // const noonString = Utilities.formatDate(day, TIME_ZONE, 'MMMM dd, yyyy hh:mm:ss z');
  // // day = new Date(noonString);
  // let timeZone = "pp";
  // day = new Date(day.toLocaleString("en-US", {timeZone: TIME_ZONE}))
  // var data = [day, null, x];
  // if (notes != null)
  //     data.append(notes);
  // if ((day.getDay()>0 && day.getDay()<6) &&
  //   (((day.getHours()>=9)
  //   "\n"+day.getDay()+" "+day.getHours()+" "+day.getMinutes()+" "+timeZone
  
  return ContentService.createTextOutput("Sukses\n"+timerType+" "+state+
    "\n<a href='https://docs.google.com/spreadsheets/d/1vWUg25bywkFqOt9xk6Nof8flUJcFw9q_nd79Y2KHdnU/edit?usp=sharing'>link</a>"+"\n"+datetime);
}